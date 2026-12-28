import AppKit
import Foundation

// ============================================================================
// DeliveryHandoffEngine — 交付态 Diff 预览 / 5 秒微展条摘要 / 跨 Agent 交接包
// ----------------------------------------------------------------------------
// 全部保持 0-Token 确定性逻辑；FileDiffReader 严格校验 cwd 路径边界并在后台异步执行
// 只读 git 命令（带 GIT_OPTIONAL_LOCKS=0 与 2.5s 超时保护），绝不阻塞主线程。
// ============================================================================

public enum GitDiffLineKind: String, Equatable, Sendable {
    case meta     // @@ -10,4 +10,8 @@ ...
    case added    // +...
    case removed  // -...
    case context  // 常规上下文行
}

public struct GitDiffLine: Identifiable, Equatable, Sendable {
    public let id: Int
    public let kind: GitDiffLineKind
    public let text: String
    public let oldLineNumber: Int?
    public let newLineNumber: Int?

    public var displayLineNumber: Int? {
        newLineNumber ?? oldLineNumber
    }

    public init(
        id: Int,
        kind: GitDiffLineKind,
        text: String,
        oldLineNumber: Int? = nil,
        newLineNumber: Int? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.oldLineNumber = oldLineNumber
        self.newLineNumber = newLineNumber
    }
}

public struct FileDiffPreview: Equatable, Sendable {
    public let relativePath: String
    public let lines: [GitDiffLine]
    public let addedCount: Int
    public let removedCount: Int
    public let isTruncated: Bool
    public let isUntracked: Bool
    public let emptyReason: String?

    public init(
        relativePath: String,
        lines: [GitDiffLine],
        addedCount: Int,
        removedCount: Int,
        isTruncated: Bool,
        isUntracked: Bool,
        emptyReason: String?
    ) {
        self.relativePath = relativePath
        self.lines = lines
        self.addedCount = addedCount
        self.removedCount = removedCount
        self.isTruncated = isTruncated
        self.isUntracked = isUntracked
        self.emptyReason = emptyReason
    }
}

// MARK: - GitDiffParser

public enum GitDiffParser {
    private static let binaryEmptyReason = "二进制文件，点击右侧在编辑器中查看"
    private static let noDiffEmptyReason = "当前工作区无未提交的 Git 差异（可能已提交或已还原）"

    private static let metaPrefixes: [String] = [
        "diff --git",
        "index ",
        "new file mode",
        "deleted file mode",
        "old mode",
        "new mode",
        "similarity index",
        "rename from",
        "rename to",
    ]

    public static func parse(
        _ rawDiff: String,
        relativePath: String,
        maxLines: Int = 80
    ) -> FileDiffPreview {
        let normalized = rawDiff.replacingOccurrences(of: "\r\n", with: "\n")
        let rawLines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let lineLimit = max(0, maxLines)

        var parsedLines: [GitDiffLine] = []
        var addedCount = 0
        var removedCount = 0
        var isTruncated = false
        var sawBinaryMarker = false
        var inHunk = false
        var currentOldLine: Int? = nil
        var currentNewLine: Int? = nil

        for line in rawLines {
            if line.isEmpty {
                continue
            }

            if line.hasPrefix("diff --git") {
                inHunk = false
                currentOldLine = nil
                currentNewLine = nil
                continue
            }

            if line.hasPrefix("Binary files ") {
                sawBinaryMarker = true
                inHunk = false
                currentOldLine = nil
                currentNewLine = nil
                continue
            }

            if metaPrefixes.contains(where: { line.hasPrefix($0) }) {
                continue
            }

            if !inHunk && (line.hasPrefix("--- ") || line.hasPrefix("+++ ")) {
                continue
            }

            if line.hasPrefix("\\ No newline at end of file") {
                continue
            }

            let kind: GitDiffLineKind
            let oldLineNumber: Int?
            let newLineNumber: Int?
            if line.hasPrefix("@@") {
                inHunk = true
                kind = .meta
                if let hunkStart = parseHunkHeader(line) {
                    currentOldLine = hunkStart.oldStart
                    currentNewLine = hunkStart.newStart
                } else {
                    currentOldLine = nil
                    currentNewLine = nil
                }
                oldLineNumber = nil
                newLineNumber = nil
            } else if line.hasPrefix("+") && (inHunk || !line.hasPrefix("+++")) {
                kind = .added
                addedCount += 1
                oldLineNumber = nil
                newLineNumber = currentNewLine
                if let current = currentNewLine {
                    currentNewLine = current + 1
                }
            } else if line.hasPrefix("-") && (inHunk || !line.hasPrefix("---")) {
                kind = .removed
                removedCount += 1
                oldLineNumber = currentOldLine
                newLineNumber = nil
                if let current = currentOldLine {
                    currentOldLine = current + 1
                }
            } else {
                kind = .context
                oldLineNumber = currentOldLine
                newLineNumber = currentNewLine
                if let currentOld = currentOldLine {
                    currentOldLine = currentOld + 1
                }
                if let currentNew = currentNewLine {
                    currentNewLine = currentNew + 1
                }
            }

            if parsedLines.count < lineLimit {
                parsedLines.append(
                    GitDiffLine(
                        id: parsedLines.count,
                        kind: kind,
                        text: line,
                        oldLineNumber: oldLineNumber,
                        newLineNumber: newLineNumber
                    )
                )
            } else {
                isTruncated = true
            }
        }

        let emptyReason: String?
        if parsedLines.isEmpty {
            emptyReason = sawBinaryMarker ? binaryEmptyReason : noDiffEmptyReason
        } else {
            emptyReason = nil
        }

        return FileDiffPreview(
            relativePath: relativePath,
            lines: parsedLines,
            addedCount: addedCount,
            removedCount: removedCount,
            isTruncated: isTruncated,
            isUntracked: false,
            emptyReason: emptyReason
        )
    }

    private static func parseHunkHeader(_ line: String) -> (oldStart: Int, newStart: Int)? {
        guard let regex = try? NSRegularExpression(
            pattern: #"^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@"#
        ) else {
            return nil
        }
        let range = NSRange(line.startIndex..<line.endIndex, in: line)
        guard let match = regex.firstMatch(in: line, range: range),
              match.numberOfRanges >= 3,
              let oldRange = Range(match.range(at: 1), in: line),
              let newRange = Range(match.range(at: 2), in: line),
              let oldStart = Int(line[oldRange]),
              let newStart = Int(line[newRange]) else {
            return nil
        }
        return (oldStart, newStart)
    }
}

// MARK: - FileDiffReader

public enum FileDiffReader {
    private static let gitPath = "/usr/bin/git"
    private static let gitTimeoutSeconds: TimeInterval = 2.5
    private static let maxUntrackedBytes = 256 * 1024

    public static func resolveSafeFileURL(
        cwd: String,
        filePath: String
    ) -> (url: URL, relativePath: String)? {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedFilePath = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, !trimmedFilePath.isEmpty else {
            return nil
        }

        let cwdURL = URL(fileURLWithPath: trimmedCwd, isDirectory: true).standardizedFileURL
        let cwdPath = stripTrailingSlash(cwdURL.path)

        let targetURL: URL
        if trimmedFilePath.hasPrefix("/") {
            targetURL = URL(fileURLWithPath: trimmedFilePath).standardizedFileURL
        } else {
            targetURL = cwdURL.appendingPathComponent(trimmedFilePath).standardizedFileURL
        }
        let targetPath = stripTrailingSlash(targetURL.path)

        let lexicalInside = isPath(targetPath, insideOrEqualTo: cwdPath)

        let cwdExists = FileManager.default.fileExists(atPath: cwdPath)
        let targetExists = FileManager.default.fileExists(atPath: targetPath)

        let resolvedCwdPath = stripTrailingSlash(cwdURL.resolvingSymlinksInPath().path)
        let resolvedTargetPath = stripTrailingSlash(targetURL.resolvingSymlinksInPath().path)
        let resolvedInside = isPath(resolvedTargetPath, insideOrEqualTo: resolvedCwdPath)

        // 若目标在磁盘上真实存在，必须同时满足真实物理路径不越出 cwd 子树（防止符号链接逃逸）。
        if targetExists && !resolvedInside {
            return nil
        }

        if lexicalInside {
            let relative = makeRelativePath(targetPath: targetPath, basePath: cwdPath)
            return (targetURL, relative)
        }

        // 处理 macOS 常见别名场景（如 /var 与 /private/var）且 cwd 存在时。
        if cwdExists && resolvedInside {
            let relative = makeRelativePath(targetPath: resolvedTargetPath, basePath: resolvedCwdPath)
            return (targetURL, relative)
        }

        return nil
    }

    private static let blockedExternalPrefixes: [String] = [
        "/etc",
        "/private/etc",
        "/System",
        "/usr",
        "/sbin",
        "/bin",
        "/dev",
        "/var/root",
        "/private/var/root",
        "/Library/Keychains",
    ]

    /// 解析允许只读预览与在编辑器中打开的文件 URL：
    /// 1. 优先匹配当前 `cwd` 子树内文件（复用严格 `resolveSafeFileURL`）；
    /// 2. 若 Agent 跨仓库修改了本机其他项目的绝对路径（或 `cwd` 内软链指向外部正常文件），
    ///    在拦截相对路径 `..` 穿越与系统敏感目录的前提下放行，供 `loadDiff` 自动定位其所属 Git 仓库。
    public static func resolveInspectableFileURL(
        cwd: String,
        filePath: String
    ) -> (url: URL, displayPath: String, isExternal: Bool)? {
        if let safe = resolveSafeFileURL(cwd: cwd, filePath: filePath) {
            return (safe.url, safe.relativePath, false)
        }

        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedFilePath = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedFilePath.isEmpty, !trimmedFilePath.contains("\0") else {
            return nil
        }

        let expandedPath: String
        if trimmedFilePath == "~" {
            return nil
        } else if trimmedFilePath.hasPrefix("~/") {
            let home = stripTrailingSlash(FileManager.default.homeDirectoryForCurrentUser.path)
            expandedPath = home + String(trimmedFilePath.dropFirst())
        } else {
            expandedPath = trimmedFilePath
        }

        let rawComponents = expandedPath.split(separator: "/", omittingEmptySubsequences: true)
        if rawComponents.contains("..") {
            return nil
        }

        let candidateURL: URL
        if expandedPath.hasPrefix("/") {
            candidateURL = URL(fileURLWithPath: expandedPath).standardizedFileURL
        } else if !trimmedCwd.isEmpty {
            let cwdURL = URL(fileURLWithPath: trimmedCwd, isDirectory: true).standardizedFileURL
            candidateURL = cwdURL.appendingPathComponent(expandedPath).standardizedFileURL
            // 相对路径（如符号链接指向外部文件）必须词法上位于 cwd 之内。
            guard isPath(stripTrailingSlash(candidateURL.path), insideOrEqualTo: stripTrailingSlash(cwdURL.path)) else {
                return nil
            }
        } else {
            return nil
        }

        let lexicalPath = stripTrailingSlash(candidateURL.path)
        let resolvedPath = stripTrailingSlash(resolvePathPreservingMissingTail(candidateURL).path)
        guard !isBlockedExternalPath(lexicalPath), !isBlockedExternalPath(resolvedPath) else {
            return nil
        }

        return (candidateURL, abbreviateHomePath(lexicalPath), true)
    }

    public static func loadDiff(
        cwd: String,
        filePath: String,
        maxLines: Int = 80,
        committedAfterEpochMs: Double? = nil
    ) async -> FileDiffPreview {
        await Task.detached(priority: .userInitiated) {
            let fallbackPath = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let target = resolveInspectableFileURL(cwd: cwd, filePath: filePath) else {
                let isSystemPath = fallbackPath.hasPrefix("/") && !fallbackPath.split(separator: "/").contains("..")
                return FileDiffPreview(
                    relativePath: fallbackPath,
                    lines: [],
                    addedCount: 0,
                    removedCount: 0,
                    isTruncated: false,
                    isUntracked: false,
                    emptyReason: isSystemPath
                        ? "系统敏感路径暂不支持直接预览"
                        : "文件路径不在当前项目目录内"
                )
            }

            if target.displayPath.isEmpty {
                return FileDiffPreview(
                    relativePath: "",
                    lines: [],
                    addedCount: 0,
                    removedCount: 0,
                    isTruncated: false,
                    isUntracked: false,
                    emptyReason: "请选择具体文件查看差异"
                )
            }

            let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            let gitRoot: String?
            let gitRelativePath: String
            let labelPath: String
            let externalRepoName: String?

            if !target.isExternal {
                if let discovered = await discoverGitRepoAndRelativePath(for: target.url) {
                    gitRoot = discovered.repoRoot
                    gitRelativePath = discovered.relativePath
                    labelPath = target.displayPath
                    let resolvedCwd = stripTrailingSlash(
                        URL(fileURLWithPath: trimmedCwd, isDirectory: true)
                            .resolvingSymlinksInPath()
                            .path
                    )
                    if discovered.repoRoot != resolvedCwd
                        && isPath(discovered.repoRoot, insideOrEqualTo: resolvedCwd) {
                        let repoName = URL(fileURLWithPath: discovered.repoRoot).lastPathComponent
                        externalRepoName = repoName.isEmpty ? nil : repoName
                    } else {
                        externalRepoName = nil
                    }
                } else {
                    gitRoot = nil
                    gitRelativePath = ""
                    labelPath = target.displayPath
                    externalRepoName = nil
                }
            } else if let discovered = await discoverGitRepoAndRelativePath(for: target.url) {
                gitRoot = discovered.repoRoot
                gitRelativePath = discovered.relativePath
                let repoName = URL(fileURLWithPath: discovered.repoRoot).lastPathComponent
                externalRepoName = repoName.isEmpty ? nil : repoName
                labelPath = repoName.isEmpty ? discovered.relativePath : "\(repoName)/\(discovered.relativePath)"
            } else {
                gitRoot = nil
                gitRelativePath = ""
                labelPath = target.displayPath
                externalRepoName = nil
            }

            guard let gitRoot, !gitRelativePath.isEmpty else {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: target.url.path, isDirectory: &isDir), !isDir.boolValue {
                    return buildUntrackedPreview(
                        fileURL: target.url,
                        relativePath: labelPath,
                        maxLines: maxLines,
                        treatAsUntracked: false
                    )
                }
                return FileDiffPreview(
                    relativePath: labelPath,
                    lines: [],
                    addedCount: 0,
                    removedCount: 0,
                    isTruncated: false,
                    isUntracked: false,
                    emptyReason: "文件不存在或不在 Git 仓库内"
                )
            }

            let headResult = await runGit(
                cwd: gitRoot,
                arguments: ["diff", "--no-color", "-U2", "HEAD", "--", gitRelativePath]
            )

            let effectiveDiffOutput: String
            if headResult.exitCode == 0 {
                effectiveDiffOutput = headResult.stdout
            } else {
                // 例如初始空仓库尚无 HEAD，降级执行不带 HEAD 的只读 diff。
                let fallbackResult = await runGit(
                    cwd: gitRoot,
                    arguments: ["diff", "--no-color", "-U2", "--", gitRelativePath]
                )
                effectiveDiffOutput = fallbackResult.stdout
            }

            if !effectiveDiffOutput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return GitDiffParser.parse(
                    effectiveDiffOutput,
                    relativePath: labelPath,
                    maxLines: maxLines
                )
            }

            // Diff 为空时检查是否为未追踪新文件（??）。
            let statusResult = await runGit(
                cwd: gitRoot,
                arguments: ["status", "--porcelain", "--", gitRelativePath]
            )
            let isUntracked = statusResult.exitCode == 0 && statusResult.stdout
                .split(separator: "\n", omittingEmptySubsequences: true)
                .contains { $0.hasPrefix("?? ") || $0.hasPrefix("??\t") }

            if isUntracked {
                return buildUntrackedPreview(fileURL: target.url, relativePath: labelPath, maxLines: maxLines)
            }

            // 当前 cwd 不是 Git 仓库时，也允许直接只读预览文件内容。
            if statusResult.exitCode != 0 {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: target.url.path, isDirectory: &isDir), !isDir.boolValue {
                    return buildUntrackedPreview(
                        fileURL: target.url,
                        relativePath: labelPath,
                        maxLines: maxLines,
                        treatAsUntracked: false
                    )
                }
            }

            // 工作区干净且文件属于已追踪文件时，若提供了波次开始时间，尝试回退读取本波次期间已提交的改动（支持波次内多次提交）。
            if !isUntracked,
               statusResult.exitCode == 0,
               let thresholdMs = committedAfterEpochMs,
               thresholdMs > 0 {
                let waveCommits = await fetchWaveCommits(
                    repoRoot: gitRoot,
                    committedAfterEpochMs: thresholdMs,
                    relativePath: gitRelativePath
                )
                if let newest = waveCommits.first, let oldest = waveCommits.last {
                    let rawDiffResult: GitCommandResult
                    if waveCommits.count == 1 {
                        rawDiffResult = await runGit(
                            cwd: gitRoot,
                            arguments: ["-c", "core.quotePath=false", "show", "--no-color", "--format=", "-U3", newest.hash, "--", gitRelativePath]
                        )
                    } else {
                        let parentCheck = await runGit(
                            cwd: gitRoot,
                            arguments: ["rev-parse", "--verify", "--quiet", "\(oldest.hash)~1"]
                        )
                        if parentCheck.exitCode == 0 {
                            rawDiffResult = await runGit(
                                cwd: gitRoot,
                                arguments: ["-c", "core.quotePath=false", "diff", "--no-color", "-U3", "\(oldest.hash)~1", newest.hash, "--", gitRelativePath]
                            )
                        } else {
                            rawDiffResult = await runGit(
                                cwd: gitRoot,
                                arguments: ["-c", "core.quotePath=false", "show", "--no-color", "--format=", "-U3", newest.hash, "--", gitRelativePath]
                            )
                        }
                    }

                    if rawDiffResult.exitCode == 0,
                       !rawDiffResult.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        let parsed = GitDiffParser.parse(
                            rawDiffResult.stdout,
                            relativePath: labelPath,
                            maxLines: maxLines
                        )
                        if !parsed.lines.isEmpty {
                            let subjectTail = newest.subject.isEmpty ? "" : " \(newest.subject)"
                            let metaText = waveCommits.count == 1
                                ? "已提交改动 · \(newest.shortHash)\(subjectTail)"
                                : "本轮 \(waveCommits.count) 次提交 · 最新 \(newest.shortHash)\(subjectTail)"
                            let metaLine = GitDiffLine(
                                id: -1,
                                kind: .meta,
                                text: metaText,
                                oldLineNumber: nil,
                                newLineNumber: nil
                            )
                            return FileDiffPreview(
                                relativePath: parsed.relativePath,
                                lines: [metaLine] + parsed.lines,
                                addedCount: parsed.addedCount,
                                removedCount: parsed.removedCount,
                                isTruncated: parsed.isTruncated,
                                isUntracked: false,
                                emptyReason: nil
                            )
                        }
                    }
                }
            }

            let cleanReason = externalRepoName.map {
                "所在仓库（\($0)）无未提交的 Git 差异（可能已提交或已还原）"
            } ?? "当前工作区无未提交的 Git 差异（可能已提交或已还原）"

            return FileDiffPreview(
                relativePath: labelPath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: false,
                emptyReason: cleanReason
            )
        }.value
    }

    public struct WaveRepoDiffFallbackResult: Sendable {
        public let repoRoot: String
        public let scopeLabel: String
        public let commitSummary: String?
        public let files: [ApprovalChangedFileItem]
        public let fullPathsByDisplayPath: [String: String]
        public let repoGroups: [ApprovalRepoDiffGroup]

        public init(
            repoRoot: String,
            scopeLabel: String,
            commitSummary: String?,
            files: [ApprovalChangedFileItem],
            fullPathsByDisplayPath: [String: String],
            repoGroups: [ApprovalRepoDiffGroup] = []
        ) {
            self.repoRoot = repoRoot
            self.scopeLabel = scopeLabel
            self.commitSummary = commitSummary
            self.files = files
            self.fullPathsByDisplayPath = fullPathsByDisplayPath
            self.repoGroups = repoGroups
        }
    }

    private static let maxGitAncestorWalkDepth = 6
    private static let maxReferencedRepoDirs = 12
    private static let subRepoNoiseDirectoryNames: Set<String> = [
        ".git",
        "node_modules",
        "logs",
        "build",
        ".build",
        "dist",
        "target",
        "deriveddata",
        "__pycache__",
        ".swiftpm",
        ".next",
        ".turbo",
        ".venv",
        "venv",
    ]

    /// 快速同步检查路径自身（若为已存在目录）或其最多 6 层父目录内是否存在 `.git` 标记；绝不派生子进程。
    public static func hasGitAncestor(for path: String) -> Bool {
        nearestGitAncestorDir(for: path) != nil
    }

    /// 规范化物理绝对路径用于跨仓合并与去重（解析软链并统一 macOS `/private/var`、`/private/tmp` 别名）。
    static func canonicalizePath(_ rawPath: String) -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let expanded = expandHomePathIfNeeded(trimmed) else { return "" }
        let standardized = URL(fileURLWithPath: expanded).standardizedFileURL
        let resolved = stripTrailingSlash(resolvePathPreservingMissingTail(standardized).path)
        if resolved.hasPrefix("/private/var/") {
            return "/var/" + resolved.dropFirst("/private/var/".count)
        }
        if resolved == "/private/var" {
            return "/var"
        }
        if resolved.hasPrefix("/private/tmp/") {
            return "/tmp/" + resolved.dropFirst("/private/tmp/".count)
        }
        if resolved == "/private/tmp" {
            return "/tmp"
        }
        return resolved
    }

    static func nearestGitAncestorDir(for path: String) -> String? {
        guard let expanded = expandHomePathIfNeeded(path) else { return nil }
        let fm = FileManager.default
        let standardized = URL(fileURLWithPath: expanded).standardizedFileURL
        var isDir: ObjCBool = false
        var current: URL
        if fm.fileExists(atPath: standardized.path, isDirectory: &isDir), isDir.boolValue {
            current = standardized
        } else {
            current = standardized.deletingLastPathComponent()
        }

        for _ in 0...maxGitAncestorWalkDepth {
            let dotGitPath = current.appendingPathComponent(".git").path
            if fm.fileExists(atPath: dotGitPath) {
                return stripTrailingSlash(current.resolvingSymlinksInPath().path)
            }
            let parent = current.deletingLastPathComponent()
            if parent.path == current.path {
                break
            }
            current = parent
        }
        return nil
    }

    /// 同步判定单条改动路径是否可在本地审阅 Diff（排除 `/tmp`、已删除非 Git 文件与远端容器路径）。
    public static func isInspectableLocalChangePath(_ rawPath: String, workspaceCwd: String) -> Bool {
        let trimmedRaw = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedRaw.isEmpty,
              !trimmedRaw.contains("\0"),
              !WaveCodeChangesSection.isTemporaryPath(trimmedRaw),
              let expandedRaw = expandHomePathIfNeeded(trimmedRaw) else {
            return false
        }
        if expandedRaw.split(separator: "/", omittingEmptySubsequences: true).contains("..") {
            return false
        }

        let resolvedPath: String
        if expandedRaw.hasPrefix("/") {
            resolvedPath = stripTrailingSlash(URL(fileURLWithPath: expandedRaw).standardizedFileURL.path)
        } else {
            let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedCwd.isEmpty,
                  let expandedCwd = expandHomePathIfNeeded(trimmedCwd) else {
                return false
            }
            let cwdURL = URL(fileURLWithPath: expandedCwd, isDirectory: true).standardizedFileURL
            resolvedPath = stripTrailingSlash(cwdURL.appendingPathComponent(expandedRaw).standardizedFileURL.path)
        }

        guard !isBlockedExternalPath(resolvedPath) else { return false }

        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: resolvedPath, isDirectory: &isDir), !isDir.boolValue {
            return true
        }
        return hasGitAncestor(for: resolvedPath)
    }

    /// 从执行命令中提取本机真实存在且属于 Git 仓库的目录（支持 `cd`、`git <flags> -C`、续行符与相对路径），按首次出现顺序去重。
    public static func extractReferencedLocalRepoDirs(
        from commands: [String],
        baseCwd: String? = nil
    ) -> [String] {
        guard !commands.isEmpty else { return [] }
        let fm = FileManager.default
        var results: [String] = []
        var seenRoots: Set<String> = []

        let normalizedBaseCwd: String? = {
            guard let raw = baseCwd?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty,
                  let expanded = expandHomePathIfNeeded(raw) else {
                return nil
            }
            return stripTrailingSlash(URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL.path)
        }()

        func recordCandidateDir(_ rawDir: String, baseDir: String?) -> String? {
            let trimmed = rawDir.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  trimmed != "-",
                  !trimmed.contains("$"),
                  !trimmed.contains("`") else {
                return nil
            }

            let resolvedPath: String
            if trimmed == "~" {
                return nil
            } else if trimmed.hasPrefix("~/") {
                guard let expanded = expandHomePathIfNeeded(trimmed) else { return nil }
                resolvedPath = stripTrailingSlash(URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL.path)
            } else if trimmed.hasPrefix("/") {
                resolvedPath = stripTrailingSlash(URL(fileURLWithPath: trimmed, isDirectory: true).standardizedFileURL.path)
            } else {
                guard let baseDir, !baseDir.isEmpty else { return nil }
                resolvedPath = stripTrailingSlash(
                    URL(fileURLWithPath: baseDir, isDirectory: true)
                        .appendingPathComponent(trimmed, isDirectory: true)
                        .standardizedFileURL
                        .path
                )
            }

            guard !isBlockedExternalPath(resolvedPath) else { return nil }
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: resolvedPath, isDirectory: &isDir), isDir.boolValue else {
                return nil
            }
            if let gitRoot = nearestGitAncestorDir(for: resolvedPath),
               results.count < maxReferencedRepoDirs,
               seenRoots.insert(gitRoot).inserted {
                results.append(gitRoot)
            }
            return resolvedPath
        }

        func inspectCommand(_ command: String, initialDir: String?, depth: Int) {
            guard !command.isEmpty, depth <= 2, results.count < maxReferencedRepoDirs else { return }
            let segments = ApprovalGitDiffInspector.splitShellSegmentsForInspection(command)
            var currentDir = initialDir

            for segment in segments {
                if results.count >= maxReferencedRepoDirs { return }
                let tokens = ApprovalGitDiffInspector.tokenizeShellWordsForInspection(segment)
                guard !tokens.isEmpty else { continue }

                var idx = 0
                while idx < tokens.count {
                    let tok = tokens[idx]
                    if tok == "env" || tok == "rtk" || tok == "sudo" {
                        idx += 1
                        continue
                    }
                    if tok.contains("="), !tok.hasPrefix("-"), !tok.hasPrefix("/") {
                        idx += 1
                        continue
                    }
                    break
                }
                guard idx < tokens.count else { continue }
                let head = tokens[idx]
                let headBase = URL(fileURLWithPath: head).lastPathComponent.lowercased()

                if head == "cd", idx + 1 < tokens.count {
                    if let resolved = recordCandidateDir(tokens[idx + 1], baseDir: currentDir) {
                        currentDir = resolved
                    }
                    continue
                }

                if (headBase == "bash" || headBase == "sh" || headBase == "zsh"),
                   let cIdx = tokens[(idx + 1)...].firstIndex(where: { $0 == "-c" || $0 == "-lc" }),
                   cIdx + 1 < tokens.count {
                    inspectCommand(tokens[cIdx + 1], initialDir: currentDir, depth: depth + 1)
                    continue
                }

                if let gitCmd = ApprovalGitDiffInspector.parseGitCommandForInspection(
                    tokens: Array(tokens[idx...]),
                    baseDir: currentDir ?? ""
                ), let explicitDir = gitCmd.explicitDirectory, !explicitDir.isEmpty {
                    let rawExplicit = gitCmd.rawExplicitDirectory ?? explicitDir
                    if rawExplicit.hasPrefix("/") || rawExplicit.hasPrefix("~/") || currentDir != nil {
                        _ = recordCandidateDir(explicitDir, baseDir: currentDir)
                    }
                }
            }
        }

        for command in commands {
            if results.count >= maxReferencedRepoDirs { break }
            inspectCommand(command, initialDir: normalizedBaseCwd, depth: 0)
        }
        return results
    }

    /// 判断整轮波次是否存在可在本地打开的 Diff（无本地可检视改动时隐藏 `[看 Diff]` 入口）。
    public static func hasInspectableWaveDiff(
        workspaceCwd: String,
        changes: [FileChangeSummary],
        targetRepo: String? = nil,
        extraRepoRoots: [String] = []
    ) -> Bool {
        _ = targetRepo
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonTempChanges = changes.filter { !WaveCodeChangesSection.isTemporaryPath($0.path) }

        if nonTempChanges.contains(where: { isInspectableLocalChangePath($0.path, workspaceCwd: trimmedCwd) }) {
            return true
        }

        let fm = FileManager.default
        for rawRoot in extraRepoRoots {
            guard let expanded = expandHomePathIfNeeded(rawRoot) else { continue }
            let normalized = stripTrailingSlash(URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL.path)
            guard !isBlockedExternalPath(normalized) else { continue }
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: normalized, isDirectory: &isDir),
               isDir.boolValue,
               hasGitAncestor(for: normalized) {
                return true
            }
        }

        return false
    }

    private static func expandHomePathIfNeeded(_ rawPath: String) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "~" else { return nil }
        if trimmed.hasPrefix("~/") {
            let home = stripTrailingSlash(FileManager.default.homeDirectoryForCurrentUser.path)
            return home + String(trimmed.dropFirst())
        }
        return trimmed
    }

    public static func loadWaveRepoDiffFallback(
        workspaceCwd: String,
        targetRepo: String? = nil,
        extraRepoRoots: [String] = [],
        hintFilePaths: [String] = [],
        committedAfterEpochMs: Double?,
        maxFiles: Int = 80,
        maxLinesPerFile: Int = 260
    ) async -> WaveRepoDiffFallbackResult? {
        await Task.detached(priority: .userInitiated) {
            let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedCwd.isEmpty || !extraRepoRoots.isEmpty || !hintFilePaths.isEmpty else { return nil }

            let fileLimit = max(1, maxFiles)
            let lineLimit = max(1, maxLinesPerFile)
            let candidates = await discoverCandidateRepos(
                workspaceCwd: trimmedCwd,
                targetRepo: targetRepo,
                extraRepoRoots: extraRepoRoots,
                hintFilePaths: hintFilePaths
            )
            guard !candidates.isEmpty else { return nil }

            struct RawRepoEntry {
                let repoRoot: String
                let subRepoName: String?
                let repoRelativePath: String
                let statusCode: String
                let preview: FileDiffPreview
                let isCommitted: Bool
            }

            struct MatchedRepoMeta {
                let repoRoot: String
                let subRepoName: String?
                let scopeLabel: String
                let commitSummary: String?
                let hiddenNoiseFileCount: Int
                let totalFileCount: Int
                let addedLines: Int
                let deletedLines: Int
            }

            var rawEntries: [RawRepoEntry] = []
            var matchedMetas: [MatchedRepoMeta] = []
            var sawCommitted = false
            var sawDirty = false

            for candidate in candidates {
                if rawEntries.count >= fileLimit { break }
                var candidateMatched = false

                if let thresholdMs = committedAfterEpochMs, thresholdMs > 0 {
                    let waveCommits = await fetchWaveCommits(
                        repoRoot: candidate.repoRoot,
                        committedAfterEpochMs: thresholdMs,
                        relativePath: nil
                    )
                    if let newest = waveCommits.first, let oldest = waveCommits.last {
                        let tail = newest.subject.isEmpty ? newest.shortHash : "\(newest.shortHash) \(newest.subject)"
                        let commitSummary = waveCommits.count == 1
                            ? tail
                            : "本轮 \(waveCommits.count) 次提交 · 最新 \(tail)"

                        let diffResult: GitCommandResult
                        if waveCommits.count == 1 {
                            diffResult = await runGit(
                                cwd: candidate.repoRoot,
                                arguments: ["-c", "core.quotePath=false", "show", "--no-color", "--format=", "-U3", newest.hash]
                            )
                        } else {
                            let parentCheck = await runGit(
                                cwd: candidate.repoRoot,
                                arguments: ["rev-parse", "--verify", "--quiet", "\(oldest.hash)~1"]
                            )
                            if parentCheck.exitCode == 0 {
                                diffResult = await runGit(
                                    cwd: candidate.repoRoot,
                                    arguments: ["-c", "core.quotePath=false", "diff", "--no-color", "-U3", "\(oldest.hash)~1", newest.hash]
                                )
                            } else {
                                diffResult = await runGit(
                                    cwd: candidate.repoRoot,
                                    arguments: ["-c", "core.quotePath=false", "show", "--no-color", "--format=", "-U3", newest.hash]
                                )
                            }
                        }

                        if diffResult.exitCode == 0,
                           !diffResult.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            let sections = ApprovalGitDiffInspector.splitMultiFileUnifiedDiff(diffResult.stdout)
                            var repoAdded = 0
                            var repoAddedLines = 0
                            var repoDeletedLines = 0

                            for section in sections {
                                if rawEntries.count >= fileLimit { break }
                                let preview = GitDiffParser.parse(
                                    section.rawSection,
                                    relativePath: section.relativePath,
                                    maxLines: lineLimit
                                )
                                guard !preview.lines.isEmpty else { continue }
                                rawEntries.append(
                                    RawRepoEntry(
                                        repoRoot: candidate.repoRoot,
                                        subRepoName: candidate.subRepoName,
                                        repoRelativePath: section.relativePath,
                                        statusCode: section.statusCode,
                                        preview: preview,
                                        isCommitted: true
                                    )
                                )
                                repoAdded += 1
                                repoAddedLines += preview.addedCount
                                repoDeletedLines += preview.removedCount
                            }

                            if repoAdded > 0 {
                                candidateMatched = true
                                sawCommitted = true
                                matchedMetas.append(
                                    MatchedRepoMeta(
                                        repoRoot: candidate.repoRoot,
                                        subRepoName: candidate.subRepoName,
                                        scopeLabel: "本轮已提交改动",
                                        commitSummary: commitSummary,
                                        hiddenNoiseFileCount: 0,
                                        totalFileCount: sections.count,
                                        addedLines: repoAddedLines,
                                        deletedLines: repoDeletedLines
                                    )
                                )
                            }
                        }
                    }
                }

                // 若本轮无新提交，无论是否为主仓（subRepoName == nil）都回退检查工作区未提交脏改动。
                if !candidateMatched {
                    let displayHint = candidate.subRepoName
                        ?? ApprovalGitDiffInspector.meaningfulRepoDisplayName(from: candidate.repoRoot)
                    let remainingLimit = fileLimit - rawEntries.count
                    let target = ApprovalGitDiffTarget(
                        repoPath: candidate.repoRoot,
                        repoDisplayName: displayHint,
                        actionKind: .stageOrWrite
                    )
                    let snapshot = await ApprovalGitDiffInspector.loadRepoChanges(
                        target: target,
                        maxFiles: remainingLimit,
                        maxLinesPerFile: lineLimit
                    )
                    var repoAdded = 0
                    var repoAddedLines = 0
                    var repoDeletedLines = 0
                    for rawItem in snapshot.files where !rawItem.preview.lines.isEmpty {
                        if rawEntries.count >= fileLimit { break }
                        let repoRel = rawItem.repoRelativePath ?? rawItem.relativePath
                        rawEntries.append(
                            RawRepoEntry(
                                repoRoot: candidate.repoRoot,
                                subRepoName: candidate.subRepoName,
                                repoRelativePath: repoRel,
                                statusCode: rawItem.statusCode,
                                preview: rawItem.preview,
                                isCommitted: false
                            )
                        )
                        repoAdded += 1
                        repoAddedLines += rawItem.addedCount
                        repoDeletedLines += rawItem.removedCount
                    }

                    if repoAdded > 0 {
                        sawDirty = true
                        matchedMetas.append(
                            MatchedRepoMeta(
                                repoRoot: candidate.repoRoot,
                                subRepoName: candidate.subRepoName,
                                scopeLabel: "未提交改动",
                                commitSummary: nil,
                                hiddenNoiseFileCount: snapshot.hiddenNoiseFileCount,
                                totalFileCount: max(repoAdded, snapshot.totalFileCount),
                                addedLines: repoAddedLines,
                                deletedLines: repoDeletedLines
                            )
                        )
                    }
                }
            }

            guard !rawEntries.isEmpty, let primaryRoot = matchedMetas.first?.repoRoot else {
                return nil
            }

            let isMultiRepo = matchedMetas.count > 1
            let disambiguatedNames = ApprovalGitDiffInspector.disambiguateRepoDisplayNames(
                for: matchedMetas.map(\.repoRoot)
            )

            var aggregatedItems: [ApprovalChangedFileItem] = []
            aggregatedItems.reserveCapacity(rawEntries.count)
            var aggregatedFullPaths: [String: String] = [:]

            for entry in rawEntries {
                let repoDisplayName = disambiguatedNames[entry.repoRoot]
                    ?? entry.subRepoName
                    ?? ApprovalGitDiffInspector.meaningfulRepoDisplayName(from: entry.repoRoot)
                let displayPath: String
                if isMultiRepo {
                    displayPath = "\(repoDisplayName)/\(entry.repoRelativePath)"
                } else {
                    displayPath = entry.subRepoName.map { "\($0)/\(entry.repoRelativePath)" }
                        ?? entry.repoRelativePath
                }
                let adjustedPreview = FileDiffPreview(
                    relativePath: displayPath,
                    lines: entry.preview.lines,
                    addedCount: entry.preview.addedCount,
                    removedCount: entry.preview.removedCount,
                    isTruncated: entry.preview.isTruncated,
                    isUntracked: entry.preview.isUntracked,
                    emptyReason: entry.preview.emptyReason
                )
                aggregatedItems.append(
                    ApprovalChangedFileItem(
                        relativePath: displayPath,
                        statusCode: entry.statusCode,
                        addedCount: entry.preview.addedCount,
                        removedCount: entry.preview.removedCount,
                        preview: adjustedPreview,
                        repoRoot: entry.repoRoot,
                        repoDisplayName: repoDisplayName,
                        repoRelativePath: entry.repoRelativePath,
                        isCommitted: entry.isCommitted
                    )
                )
                let fullPath = URL(fileURLWithPath: entry.repoRoot, isDirectory: true)
                    .appendingPathComponent(entry.repoRelativePath)
                    .standardizedFileURL
                    .path
                aggregatedFullPaths[displayPath] = fullPath
            }

            let repoGroups: [ApprovalRepoDiffGroup] = matchedMetas.map { meta in
                let displayName = disambiguatedNames[meta.repoRoot]
                    ?? meta.subRepoName
                    ?? ApprovalGitDiffInspector.meaningfulRepoDisplayName(from: meta.repoRoot)
                return ApprovalRepoDiffGroup(
                    repoRoot: meta.repoRoot,
                    repoDisplayName: displayName,
                    scopeLabel: meta.scopeLabel,
                    commitSummary: meta.commitSummary,
                    pushTargetLabel: nil,
                    emptyReason: nil,
                    hiddenNoiseFileCount: meta.hiddenNoiseFileCount,
                    prePushWarning: nil,
                    totalFileCount: meta.totalFileCount,
                    addedLines: meta.addedLines,
                    deletedLines: meta.deletedLines
                )
            }

            let scopeLabel: String
            if isMultiRepo {
                if sawCommitted && sawDirty {
                    scopeLabel = "多仓库改动（\(matchedMetas.count) 个仓库）"
                } else if sawCommitted {
                    scopeLabel = "本轮多仓库已提交改动"
                } else {
                    scopeLabel = "多仓库未提交改动"
                }
            } else {
                scopeLabel = sawCommitted ? "本轮已提交改动" : (matchedMetas[0].subRepoName != nil ? "子仓库未提交改动" : "未提交改动")
            }

            let commitLines: [String] = matchedMetas.compactMap { meta in
                guard let summary = meta.commitSummary, !summary.isEmpty else { return nil }
                if isMultiRepo {
                    let displayName = disambiguatedNames[meta.repoRoot]
                        ?? meta.subRepoName
                        ?? ApprovalGitDiffInspector.meaningfulRepoDisplayName(from: meta.repoRoot)
                    return "[\(displayName)] \(summary)"
                }
                return summary
            }
            let commitSummary: String? = commitLines.isEmpty ? nil : commitLines.joined(separator: "\n")

            return WaveRepoDiffFallbackResult(
                repoRoot: primaryRoot,
                scopeLabel: scopeLabel,
                commitSummary: commitSummary,
                files: aggregatedItems,
                fullPathsByDisplayPath: aggregatedFullPaths,
                repoGroups: repoGroups
            )
        }.value
    }

    // MARK: - Private Helpers

    private struct WaveCommitRecord {
        let hash: String
        let shortHash: String
        let subject: String
    }

    private struct CandidateRepo {
        let repoRoot: String
        let subRepoName: String?
    }

    private static func fetchWaveCommits(
        repoRoot: String,
        committedAfterEpochMs: Double,
        relativePath: String?
    ) async -> [WaveCommitRecord] {
        var args = ["log", "--no-merges", "-n", "10", "--format=%H%x09%h%x09%ct%x09%s"]
        if let relativePath, !relativePath.isEmpty {
            args.append("--")
            args.append(relativePath)
        }
        let logResult = await runGit(cwd: repoRoot, arguments: args)
        guard logResult.exitCode == 0 else { return [] }

        let minEpochMs = committedAfterEpochMs - 60_000.0
        var commits: [WaveCommitRecord] = []
        for rawLine in logResult.stdout.split(separator: "\n", omittingEmptySubsequences: true) {
            let parts = rawLine.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            guard parts.count >= 3 else { break }
            let hash = parts[0].trimmingCharacters(in: .whitespacesAndNewlines)
            let shortHash = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !hash.isEmpty,
                  let commitSec = Double(parts[2].trimmingCharacters(in: .whitespacesAndNewlines)),
                  commitSec * 1000.0 >= minEpochMs else {
                break
            }
            let subject = parts.count > 3
                ? parts[3...].joined(separator: "\t").trimmingCharacters(in: .whitespacesAndNewlines)
                : ""
            commits.append(WaveCommitRecord(hash: hash, shortHash: shortHash, subject: subject))
        }
        return commits
    }

    private static func discoverCandidateRepos(
        workspaceCwd: String,
        targetRepo: String?,
        extraRepoRoots: [String] = [],
        hintFilePaths: [String] = []
    ) async -> [CandidateRepo] {
        let fm = FileManager.default
        var candidates: [CandidateRepo] = []
        var seenRoots: Set<String> = []

        func appendExtraRepoIfValid(_ rawPath: String) async {
            guard candidates.count < maxReferencedRepoDirs else { return }
            guard let expanded = expandHomePathIfNeeded(rawPath) else { return }
            let dirURL = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: dirURL.path, isDirectory: &isDir), isDir.boolValue else { return }
            let normalized = stripTrailingSlash(dirURL.path)
            guard !isBlockedExternalPath(normalized) else { return }
            let resolvedRoot: String
            let topLevel = await runGit(cwd: normalized, arguments: ["rev-parse", "--show-toplevel"])
            if topLevel.exitCode == 0 {
                let rawRoot = topLevel.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !rawRoot.isEmpty else { return }
                resolvedRoot = stripTrailingSlash(
                    URL(fileURLWithPath: rawRoot, isDirectory: true).resolvingSymlinksInPath().path
                )
            } else if let ancestor = nearestGitAncestorDir(for: normalized) {
                resolvedRoot = ancestor
            } else {
                return
            }
            guard !isBlockedExternalPath(resolvedRoot), seenRoots.insert(resolvedRoot).inserted else { return }
            let name = URL(fileURLWithPath: resolvedRoot, isDirectory: true).lastPathComponent
            candidates.append(CandidateRepo(repoRoot: resolvedRoot, subRepoName: name.isEmpty ? nil : name))
        }

        var isCwdDir: ObjCBool = false
        if !workspaceCwd.isEmpty,
           fm.fileExists(atPath: workspaceCwd, isDirectory: &isCwdDir),
           isCwdDir.boolValue {
            let topLevel = await runGit(cwd: workspaceCwd, arguments: ["rev-parse", "--show-toplevel"])
            if topLevel.exitCode == 0 {
                let rawRoot = topLevel.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
                if !rawRoot.isEmpty {
                    let resolvedRoot = stripTrailingSlash(
                        URL(fileURLWithPath: rawRoot, isDirectory: true).resolvingSymlinksInPath().path
                    )
                    if seenRoots.insert(resolvedRoot).inserted {
                        candidates.append(CandidateRepo(repoRoot: resolvedRoot, subRepoName: nil))
                    }
                }
            } else {
                let cwdURL = URL(fileURLWithPath: workspaceCwd, isDirectory: true).standardizedFileURL
                let resolvedCwd = stripTrailingSlash(cwdURL.resolvingSymlinksInPath().path)
                var subRepoCount = 0

                func appendSubRepoIfValid(_ dirURL: URL, fallbackName: String? = nil) -> Bool {
                    var isDir: ObjCBool = false
                    guard fm.fileExists(atPath: dirURL.path, isDirectory: &isDir), isDir.boolValue else { return false }
                    let dotGitPath = dirURL.appendingPathComponent(".git").path
                    guard fm.fileExists(atPath: dotGitPath) else { return false }
                    let resolvedRoot = stripTrailingSlash(dirURL.resolvingSymlinksInPath().path)
                    guard isPath(resolvedRoot, insideOrEqualTo: resolvedCwd), resolvedRoot != resolvedCwd else { return false }
                    guard seenRoots.insert(resolvedRoot).inserted else { return true }
                    let relName = makeRelativePath(targetPath: resolvedRoot, basePath: resolvedCwd)
                    let name = !relName.isEmpty ? relName : (fallbackName ?? dirURL.lastPathComponent)
                    candidates.append(CandidateRepo(repoRoot: resolvedRoot, subRepoName: name))
                    subRepoCount += 1
                    return true
                }

                if let rawTarget = targetRepo?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !rawTarget.isEmpty,
                   !rawTarget.hasPrefix("/"),
                   !rawTarget.split(separator: "/").contains("..") {
                    let lowered = rawTarget.lowercased()
                    if lowered != "workdir" && lowered != "workspace" {
                        _ = appendSubRepoIfValid(cwdURL.appendingPathComponent(rawTarget, isDirectory: true), fallbackName: rawTarget)
                        if subRepoCount == 0, rawTarget.contains("/"),
                           let tail = rawTarget.split(separator: "/").last.map(String.init), !tail.isEmpty {
                            _ = appendSubRepoIfValid(cwdURL.appendingPathComponent(tail, isDirectory: true), fallbackName: tail)
                        }
                    }
                }

                func scanSubRepos(in parentURL: URL, depth: Int) {
                    guard depth <= 2, subRepoCount < maxReferencedRepoDirs else { return }
                    guard let entries = try? fm.contentsOfDirectory(
                        at: parentURL,
                        includingPropertiesForKeys: [.isDirectoryKey],
                        options: [.skipsHiddenFiles]
                    ) else { return }
                    let sorted = entries.sorted {
                        $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending
                    }
                    for entryURL in sorted {
                        if subRepoCount >= maxReferencedRepoDirs { break }
                        let name = entryURL.lastPathComponent
                        if name.hasPrefix(".") || subRepoNoiseDirectoryNames.contains(name.lowercased()) {
                            continue
                        }
                        var isEntryDir: ObjCBool = false
                        guard fm.fileExists(atPath: entryURL.path, isDirectory: &isEntryDir), isEntryDir.boolValue else {
                            continue
                        }
                        if appendSubRepoIfValid(entryURL, fallbackName: name) {
                            continue
                        }
                        if depth < 2 {
                            scanSubRepos(in: entryURL, depth: depth + 1)
                        }
                    }
                }

                scanSubRepos(in: cwdURL, depth: 1)
            }
        }

        for extraRoot in extraRepoRoots.prefix(maxReferencedRepoDirs) {
            await appendExtraRepoIfValid(extraRoot)
        }

        for hintPath in hintFilePaths {
            if candidates.count >= maxReferencedRepoDirs { break }
            let trimmed = hintPath.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  !trimmed.contains("\0"),
                  !WaveCodeChangesSection.isTemporaryPath(trimmed),
                  let expanded = expandHomePathIfNeeded(trimmed) else {
                continue
            }
            let fullHint: String
            if expanded.hasPrefix("/") {
                fullHint = expanded
            } else if !workspaceCwd.isEmpty, let expandedCwd = expandHomePathIfNeeded(workspaceCwd) {
                fullHint = URL(fileURLWithPath: expandedCwd, isDirectory: true)
                    .appendingPathComponent(expanded)
                    .standardizedFileURL
                    .path
            } else {
                continue
            }
            guard !isBlockedExternalPath(fullHint),
                  let gitRoot = nearestGitAncestorDir(for: fullHint),
                  !isBlockedExternalPath(gitRoot),
                  seenRoots.insert(gitRoot).inserted else {
                continue
            }
            let name = URL(fileURLWithPath: gitRoot, isDirectory: true).lastPathComponent
            candidates.append(CandidateRepo(repoRoot: gitRoot, subRepoName: name.isEmpty ? nil : name))
        }

        return candidates
    }

    private static func isBlockedExternalPath(_ path: String) -> Bool {
        let normalized = stripTrailingSlash(path)
        if normalized == "/" {
            return true
        }
        return blockedExternalPrefixes.contains { prefix in
            isPath(normalized, insideOrEqualTo: prefix)
        }
    }

    private static func abbreviateHomePath(_ path: String) -> String {
        let home = stripTrailingSlash(FileManager.default.homeDirectoryForCurrentUser.path)
        guard !home.isEmpty, path.hasPrefix(home + "/") else {
            return path
        }
        return "~" + String(path.dropFirst(home.count))
    }

    private static func resolvePathPreservingMissingTail(_ url: URL) -> URL {
        let fm = FileManager.default
        var current = url.standardizedFileURL
        var tail: [String] = []
        while !fm.fileExists(atPath: current.path) {
            let parent = current.deletingLastPathComponent()
            if parent.path == current.path {
                return url.standardizedFileURL
            }
            tail.append(current.lastPathComponent)
            current = parent
        }
        var resolved = current.resolvingSymlinksInPath()
        for component in tail.reversed() {
            resolved.appendPathComponent(component)
        }
        return resolved.standardizedFileURL
    }

    private static func nearestExistingDirectory(for fileURL: URL) -> String? {
        let fm = FileManager.default
        var current = fileURL.standardizedFileURL.deletingLastPathComponent()
        while true {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: current.path, isDirectory: &isDir), isDir.boolValue {
                return current.resolvingSymlinksInPath().path
            }
            let parent = current.deletingLastPathComponent()
            if parent.path == current.path {
                return nil
            }
            current = parent
        }
    }

    private static func discoverGitRepoAndRelativePath(
        for fileURL: URL
    ) async -> (repoRoot: String, relativePath: String)? {
        guard let searchDir = nearestExistingDirectory(for: fileURL) else {
            return nil
        }
        let result = await runGit(
            cwd: searchDir,
            arguments: ["rev-parse", "--show-toplevel"]
        )
        guard result.exitCode == 0 else {
            return nil
        }
        let rawRoot = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawRoot.isEmpty else {
            return nil
        }
        let resolvedRoot = stripTrailingSlash(
            URL(fileURLWithPath: rawRoot, isDirectory: true).resolvingSymlinksInPath().path
        )
        let resolvedTarget = stripTrailingSlash(resolvePathPreservingMissingTail(fileURL).path)
        guard isPath(resolvedTarget, insideOrEqualTo: resolvedRoot) else {
            return nil
        }
        let rel = makeRelativePath(targetPath: resolvedTarget, basePath: resolvedRoot)
        guard !rel.isEmpty else {
            return nil
        }
        return (resolvedRoot, rel)
    }

    private static func stripTrailingSlash(_ path: String) -> String {
        if path.count > 1 && path.hasSuffix("/") {
            return String(path.dropLast())
        }
        return path
    }

    private static func isPath(_ target: String, insideOrEqualTo base: String) -> Bool {
        if target == base {
            return true
        }
        if base == "/" {
            return target.hasPrefix("/")
        }
        return target.hasPrefix(base + "/")
    }

    private static func makeRelativePath(targetPath: String, basePath: String) -> String {
        if targetPath == basePath {
            return ""
        }
        let prefix = basePath == "/" ? "/" : basePath + "/"
        var rel = targetPath.hasPrefix(prefix) ? String(targetPath.dropFirst(prefix.count)) : targetPath
        while rel.hasPrefix("/") {
            rel.removeFirst()
        }
        return rel
    }

    fileprivate static func buildUntrackedPreview(
        fileURL: URL,
        relativePath: String,
        maxLines: Int,
        treatAsUntracked: Bool = true
    ) -> FileDiffPreview {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory),
              !isDirectory.boolValue else {
            return FileDiffPreview(
                relativePath: relativePath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: true,
                emptyReason: "当前工作区无未提交的 Git 差异（可能已提交或已还原）"
            )
        }

        if let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
           let fileSize = attrs[.size] as? NSNumber,
           fileSize.intValue > maxUntrackedBytes {
            return FileDiffPreview(
                relativePath: relativePath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: true,
                emptyReason: "文件超过 256 KB，点击右侧在编辑器中查看"
            )
        }

        guard let data = try? Data(contentsOf: fileURL) else {
            return FileDiffPreview(
                relativePath: relativePath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: true,
                emptyReason: "无法读取文件内容"
            )
        }

        if data.contains(0) {
            return FileDiffPreview(
                relativePath: relativePath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: true,
                emptyReason: "二进制文件，点击右侧在编辑器中查看"
            )
        }

        guard let text = String(data: data, encoding: .utf8) else {
            return FileDiffPreview(
                relativePath: relativePath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: true,
                emptyReason: "非 UTF-8 文本文件，点击右侧在编辑器中查看"
            )
        }

        if text.isEmpty {
            return FileDiffPreview(
                relativePath: relativePath,
                lines: [],
                addedCount: 0,
                removedCount: 0,
                isTruncated: false,
                isUntracked: true,
                emptyReason: "新建空文件，暂无文本内容"
            )
        }

        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        var rawLines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if rawLines.last == "" {
            rawLines.removeLast()
        }

        let lineLimit = max(0, maxLines)
        let totalCount = rawLines.count
        let isTruncated = totalCount > lineLimit
        if !treatAsUntracked {
            var previewLines: [GitDiffLine] = [
                GitDiffLine(id: 0, kind: .meta, text: "非 Git 仓库文件 · 只读内容预览（\(relativePath)）"),
            ]
            for (idx, content) in rawLines.prefix(lineLimit).enumerated() {
                let lineNumber = idx + 1
                previewLines.append(
                    GitDiffLine(
                        id: lineNumber,
                        kind: .context,
                        text: " \(content)",
                        oldLineNumber: lineNumber,
                        newLineNumber: lineNumber
                    )
                )
            }
            return FileDiffPreview(
                relativePath: relativePath,
                lines: previewLines,
                addedCount: 0,
                removedCount: 0,
                isTruncated: isTruncated,
                isUntracked: false,
                emptyReason: rawLines.isEmpty ? "空文件，暂无文本内容" : nil
            )
        }

        let visibleLines = rawLines.prefix(lineLimit).enumerated().map { idx, content in
            GitDiffLine(
                id: idx,
                kind: .added,
                text: "+\(content)",
                oldLineNumber: nil,
                newLineNumber: idx + 1
            )
        }

        return FileDiffPreview(
            relativePath: relativePath,
            lines: visibleLines,
            addedCount: totalCount,
            removedCount: 0,
            isTruncated: isTruncated,
            isUntracked: true,
            emptyReason: visibleLines.isEmpty ? "新建空文件，暂无文本内容" : nil
        )
    }

    fileprivate struct GitCommandResult: Sendable {
        let exitCode: Int32
        let stdout: String
        let timedOut: Bool
    }

    private final class GitProcessGate: @unchecked Sendable {
        private let lock = NSLock()
        private var finished = false
        private var timeoutItem: DispatchWorkItem?
        private var continuation: CheckedContinuation<GitCommandResult, Never>?
        private var capturedData = Data()
        private var exitStatus: Int32 = -1

        init(continuation: CheckedContinuation<GitCommandResult, Never>) {
            self.continuation = continuation
        }

        func setTimeoutItem(_ item: DispatchWorkItem) {
            lock.lock()
            timeoutItem = item
            lock.unlock()
        }

        func setCapturedData(_ data: Data) {
            lock.lock()
            capturedData = data
            lock.unlock()
        }

        func setExitStatus(_ status: Int32) {
            lock.lock()
            exitStatus = status
            lock.unlock()
        }

        func finishFromGroup() {
            lock.lock()
            let data = capturedData
            let status = exitStatus
            lock.unlock()
            let text = String(data: data, encoding: .utf8) ?? ""
            finish(GitCommandResult(exitCode: status, stdout: text, timedOut: false))
        }

        func finish(_ result: GitCommandResult) {
            lock.lock()
            guard !finished, let cont = continuation else {
                lock.unlock()
                return
            }
            finished = true
            continuation = nil
            let item = timeoutItem
            timeoutItem = nil
            lock.unlock()

            item?.cancel()
            cont.resume(returning: result)
        }
    }

    fileprivate static func runGit(
        cwd: String,
        arguments: [String]
    ) async -> GitCommandResult {
        await withCheckedContinuation { continuation in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: gitPath)
            process.arguments = ["-C", cwd] + arguments

            var env = ProcessInfo.processInfo.environment
            env["GIT_OPTIONAL_LOCKS"] = "0"
            process.environment = env

            let stdoutPipe = Pipe()
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = stdoutPipe
            process.standardError = FileHandle.nullDevice

            let gate = GitProcessGate(continuation: continuation)
            let timeoutItem = DispatchWorkItem {
                if process.isRunning {
                    process.terminate()
                }
                gate.finish(GitCommandResult(exitCode: -1, stdout: "", timedOut: true))
            }
            gate.setTimeoutItem(timeoutItem)

            let outputQueue = DispatchQueue(label: "com.agentpulse.gitdiff.read", qos: .userInitiated)
            let group = DispatchGroup()

            group.enter()
            outputQueue.async {
                let data = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
                gate.setCapturedData(data)
                group.leave()
            }

            group.enter()
            process.terminationHandler = { proc in
                gate.setExitStatus(proc.terminationStatus)
                group.leave()
            }

            do {
                try process.run()
            } catch {
                // 进程未成功启动时 terminationHandler 不会触发；关闭写端确保 readDataToEndOfFile 立即返回。
                try? stdoutPipe.fileHandleForWriting.close()
                group.leave()
                gate.finish(GitCommandResult(exitCode: -1, stdout: "", timedOut: false))
                return
            }

            // 在父进程关闭 pipe 写端，确保子进程退出后读端收到 EOF。
            try? stdoutPipe.fileHandleForWriting.close()

            DispatchQueue.global(qos: .userInitiated).asyncAfter(
                deadline: .now() + gitTimeoutSeconds,
                execute: timeoutItem
            )

            group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
                gate.finishFromGroup()
            }
        }
    }
}

// MARK: - ApprovalGitDiffInspector

public enum ApprovalGitActionKind: String, Equatable, Sendable {
    case commit
    case push
    case stageOrWrite
}

public struct ApprovalGitDiffTarget: Equatable, Sendable {
    public let repoPath: String
    public let repoDisplayName: String
    public let actionKind: ApprovalGitActionKind
    public let explicitPaths: [String]
    public let stagesAll: Bool
    public let stagesTrackedOnly: Bool
    public let includesWorkingTreeAction: Bool
    public let includesPush: Bool
    public let pushRemote: String?
    public let pushSourceRef: String?
    public let pushTargetBranch: String?
    public let hasPrecedingWriteOrCommitSteps: Bool

    public init(
        repoPath: String,
        repoDisplayName: String,
        actionKind: ApprovalGitActionKind,
        explicitPaths: [String] = [],
        stagesAll: Bool = false,
        stagesTrackedOnly: Bool = false,
        includesWorkingTreeAction: Bool = true,
        includesPush: Bool = false,
        pushRemote: String? = nil,
        pushSourceRef: String? = nil,
        pushTargetBranch: String? = nil,
        hasPrecedingWriteOrCommitSteps: Bool = false
    ) {
        self.repoPath = repoPath
        self.repoDisplayName = repoDisplayName
        self.actionKind = actionKind
        self.explicitPaths = explicitPaths
        self.stagesAll = stagesAll
        self.stagesTrackedOnly = stagesTrackedOnly
        self.includesWorkingTreeAction = includesWorkingTreeAction
        self.includesPush = includesPush
        self.pushRemote = pushRemote
        self.pushSourceRef = pushSourceRef
        self.pushTargetBranch = pushTargetBranch
        self.hasPrecedingWriteOrCommitSteps = hasPrecedingWriteOrCommitSteps
    }
}

public struct ApprovalChangedFileItem: Identifiable, Equatable, Sendable {
    public var id: String { relativePath }
    public let relativePath: String
    public let statusCode: String
    public let addedCount: Int
    public let removedCount: Int
    public let preview: FileDiffPreview
    public let repoRoot: String?
    public let repoDisplayName: String?
    public let repoRelativePath: String?
    public let isCommitted: Bool?

    public init(
        relativePath: String,
        statusCode: String,
        addedCount: Int,
        removedCount: Int,
        preview: FileDiffPreview,
        repoRoot: String? = nil,
        repoDisplayName: String? = nil,
        repoRelativePath: String? = nil,
        isCommitted: Bool? = nil
    ) {
        self.relativePath = relativePath
        self.statusCode = statusCode
        self.addedCount = addedCount
        self.removedCount = removedCount
        self.preview = preview
        self.repoRoot = repoRoot
        self.repoDisplayName = repoDisplayName
        self.repoRelativePath = repoRelativePath
        self.isCommitted = isCommitted
    }
}

public struct ApprovalRepoDiffGroup: Identifiable, Equatable, Sendable {
    public var id: String { repoRoot }
    public let repoRoot: String
    public let repoDisplayName: String
    public let scopeLabel: String
    public let commitSummary: String?
    public let pushTargetLabel: String?
    public let emptyReason: String?
    public let hiddenNoiseFileCount: Int
    public let prePushWarning: String?
    public let totalFileCount: Int
    public let addedLines: Int
    public let deletedLines: Int

    public init(
        repoRoot: String,
        repoDisplayName: String,
        scopeLabel: String,
        commitSummary: String? = nil,
        pushTargetLabel: String? = nil,
        emptyReason: String? = nil,
        hiddenNoiseFileCount: Int = 0,
        prePushWarning: String? = nil,
        totalFileCount: Int = 0,
        addedLines: Int = 0,
        deletedLines: Int = 0
    ) {
        self.repoRoot = repoRoot
        self.repoDisplayName = repoDisplayName
        self.scopeLabel = scopeLabel
        self.commitSummary = commitSummary
        self.pushTargetLabel = pushTargetLabel
        self.emptyReason = emptyReason
        self.hiddenNoiseFileCount = max(0, hiddenNoiseFileCount)
        self.prePushWarning = prePushWarning
        self.totalFileCount = max(0, totalFileCount)
        self.addedLines = max(0, addedLines)
        self.deletedLines = max(0, deletedLines)
    }
}

public struct ApprovalRepoDiffSnapshot: Equatable, Sendable {
    public let repoPath: String
    public let repoDisplayName: String
    public let scopeLabel: String
    public let commitSummary: String?
    public let files: [ApprovalChangedFileItem]
    public let emptyReason: String?
    public let totalFileCount: Int
    public let maxLinesPerFileLimit: Int
    public let hiddenNoiseFileCount: Int
    public let prePushWarning: String?
    public let pushTargetLabel: String?
    public let repoGroups: [ApprovalRepoDiffGroup]

    public var hasTruncatedFiles: Bool {
        totalFileCount > files.count
    }

    public var isMultiRepo: Bool {
        repoGroups.count > 1
    }

    public init(
        repoPath: String,
        repoDisplayName: String,
        scopeLabel: String,
        commitSummary: String?,
        files: [ApprovalChangedFileItem],
        emptyReason: String?,
        totalFileCount: Int? = nil,
        maxLinesPerFileLimit: Int = 80,
        hiddenNoiseFileCount: Int = 0,
        prePushWarning: String? = nil,
        pushTargetLabel: String? = nil,
        repoGroups: [ApprovalRepoDiffGroup] = []
    ) {
        self.repoPath = repoPath
        self.repoDisplayName = repoDisplayName
        self.scopeLabel = scopeLabel
        self.commitSummary = commitSummary
        self.files = files
        self.emptyReason = emptyReason
        self.totalFileCount = max(files.count, totalFileCount ?? files.count)
        self.maxLinesPerFileLimit = max(1, maxLinesPerFileLimit)
        self.hiddenNoiseFileCount = max(0, hiddenNoiseFileCount)
        self.prePushWarning = prePushWarning
        self.pushTargetLabel = pushTargetLabel
        self.repoGroups = repoGroups
    }
}

public enum ApprovalGitDiffInspector {
    private static let writeSubcommands: Set<String> = [
        "add",
        "commit",
        "push",
        "merge",
        "rebase",
        "cherry-pick",
        "reset",
    ]

    private static let noiseDirectoryNames: Set<String> = [
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".claude",
        ".agents",
        ".codex",
        ".gemini",
        ".pi",
        ".workbuddy",
        ".cursor",
        ".agentpulse",
        ".idea",
        ".vscode",
        "node_modules",
        ".turbo",
        ".next",
        ".nuxt",
        ".swiftpm",
        ".build",
        "deriveddata",
        "target",
        "dist",
        "build",
        "coverage",
        ".gradle",
        ".venv",
        "venv",
    ]

    private static let noiseFileExtensions: Set<String> = [
        "pyc", "pyo", "pyd", "class", "o", "obj", "dylib", "so", "a", "swp", "swo",
    ]

    public static func isNoiseUntrackedPath(_ relativePath: String) -> Bool {
        let normalized = relativePath
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !normalized.isEmpty else { return false }

        let components = normalized
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)
        guard let basename = components.last else { return false }

        for component in components {
            if noiseDirectoryNames.contains(component.lowercased()) {
                return true
            }
        }

        let lowerBasename = basename.lowercased()
        if lowerBasename == ".ds_store" || lowerBasename == "thumbs.db" || lowerBasename.hasSuffix("~") {
            return true
        }

        if let dotIndex = lowerBasename.lastIndex(of: "."), dotIndex != lowerBasename.startIndex {
            let ext = String(lowerBasename[lowerBasename.index(after: dotIndex)...])
            if noiseFileExtensions.contains(ext) {
                return true
            }
        }
        return false
    }

    /// 解析单条 shell 命令中涉及的全部可检视 Git 仓库，按规范化仓库路径独立分桶聚合。
    public static func extractInspectableGitRepos(
        command: String?,
        fallbackCwd: String
    ) -> [ApprovalGitDiffTarget] {
        guard let rawCommand = command?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawCommand.isEmpty else {
            return []
        }

        struct RepoBucket {
            var repoPath: String
            var matchedActionKind: ApprovalGitActionKind
            var explicitPaths: [String] = []
            var stagesAll = false
            var stagesTrackedOnly = false
            var includesWorkingTreeAction = false
            var includesPush = false
            var pushRemote: String? = nil
            var pushSourceRef: String? = nil
            var pushTargetBranch: String? = nil
            var hasPrecedingWriteOrCommitSteps = false
        }

        let trimmedFallback = normalizePath(fallbackCwd)
        let segments = splitShellSegments(rawCommand)
        var currentDir: String? = trimmedFallback.isEmpty ? nil : trimmedFallback
        var bucketOrder: [String] = []
        var buckets: [String: RepoBucket] = [:]
        var mutatedBucketKeys: Set<String> = []
        var sawUnscopedPrecedingMutation = false

        for segment in segments {
            let tokens = tokenizeShellWords(segment)
            guard !tokens.isEmpty else { continue }

            var idx = 0
            while idx < tokens.count {
                let tok = tokens[idx]
                if tok == "env" || tok == "rtk" || tok == "sudo" {
                    idx += 1
                    continue
                }
                if tok.contains("="), !tok.hasPrefix("-"), !tok.hasPrefix("/") {
                    idx += 1
                    continue
                }
                break
            }
            guard idx < tokens.count else { continue }

            if tokens[idx] == "cd", idx + 1 < tokens.count {
                let rawDest = tokens[idx + 1]
                if rawDest != "-", !rawDest.contains("$"), !rawDest.contains("`") {
                    let resolvedCd = resolvePath(rawDest, base: currentDir ?? trimmedFallback)
                    if !resolvedCd.isEmpty {
                        currentDir = resolvedCd
                    }
                } else {
                    // 动态变量目录（如 `cd $NEW`）无法静态求值，清空当前目录避免后续命令误读外层 fallbackCwd。
                    currentDir = nil
                }
                continue
            }

            let segmentMutates = segmentHasWriteOrCommitMutation(segment: segment, tokens: tokens)
            let parsedGit = parseGitCommand(tokens: tokens, baseDir: currentDir ?? trimmedFallback)
            let segmentExplicitDir: String? = {
                if let explicit = parsedGit?.explicitDirectory {
                    let norm = normalizePath(explicit)
                    return norm.isEmpty ? nil : norm
                }
                return nil
            }()

            if let gitCommand = parsedGit,
               writeSubcommands.contains(gitCommand.subcommand) {
                let activeDir = normalizePath(gitCommand.explicitDirectory ?? currentDir ?? "")
                guard !activeDir.isEmpty else {
                    if segmentMutates {
                        sawUnscopedPrecedingMutation = true
                    }
                    continue
                }

                let bucketKey = canonicalPathForPrefixComparison(activeDir)
                let kind: ApprovalGitActionKind
                switch gitCommand.subcommand {
                case "push": kind = .push
                case "commit": kind = .commit
                default: kind = .stageOrWrite
                }

                var bucket = buckets[bucketKey] ?? {
                    bucketOrder.append(bucketKey)
                    return RepoBucket(repoPath: activeDir, matchedActionKind: kind)
                }()

                if actionPriority(kind) > actionPriority(bucket.matchedActionKind) {
                    bucket.matchedActionKind = kind
                }

                switch gitCommand.subcommand {
                case "push":
                    bucket.includesPush = true
                    let parsedPush = parseGitPushArgs(gitCommand.subcommandArgs)
                    bucket.pushRemote = parsedPush.remote
                    bucket.pushSourceRef = parsedPush.sourceRef
                    bucket.pushTargetBranch = parsedPush.targetBranch
                    if sawUnscopedPrecedingMutation || mutatedBucketKeys.contains(bucketKey) {
                        bucket.hasPrecedingWriteOrCommitSteps = true
                    }
                case "commit":
                    bucket.includesWorkingTreeAction = true
                    parseGitCommitArgs(
                        gitCommand.subcommandArgs,
                        baseDir: activeDir,
                        stagesTrackedOnly: &bucket.stagesTrackedOnly,
                        explicitPaths: &bucket.explicitPaths
                    )
                case "add":
                    bucket.includesWorkingTreeAction = true
                    parseGitAddArgs(
                        gitCommand.subcommandArgs,
                        baseDir: activeDir,
                        stagesAll: &bucket.stagesAll,
                        stagesTrackedOnly: &bucket.stagesTrackedOnly,
                        explicitPaths: &bucket.explicitPaths
                    )
                default:
                    bucket.includesWorkingTreeAction = true
                }

                buckets[bucketKey] = bucket
            }

            if segmentMutates {
                if let explicitDir = segmentExplicitDir {
                    mutatedBucketKeys.insert(canonicalPathForPrefixComparison(explicitDir))
                } else if let cur = currentDir, !cur.isEmpty {
                    mutatedBucketKeys.insert(canonicalPathForPrefixComparison(cur))
                } else {
                    sawUnscopedPrecedingMutation = true
                }
            }
        }

        let targets: [ApprovalGitDiffTarget] = bucketOrder.compactMap { key in
            guard let bucket = buckets[key] else { return nil }
            let resolvedRepo = normalizePath(bucket.repoPath)
            guard !resolvedRepo.isEmpty else { return nil }

            var deduplicatedPaths: [String] = []
            var seenPaths: Set<String> = []
            for path in bucket.explicitPaths where seenPaths.insert(path).inserted {
                deduplicatedPaths.append(path)
            }

            let finalActionKind: ApprovalGitActionKind
            let finalIncludesWorkingTree: Bool
            let finalIncludesPush: Bool
            if bucket.includesPush && !bucket.includesWorkingTreeAction {
                finalActionKind = .push
                finalIncludesWorkingTree = false
                finalIncludesPush = true
            } else {
                finalActionKind = bucket.matchedActionKind
                finalIncludesWorkingTree = bucket.includesWorkingTreeAction
                finalIncludesPush = bucket.includesPush
            }

            return ApprovalGitDiffTarget(
                repoPath: resolvedRepo,
                repoDisplayName: meaningfulRepoDisplayName(from: resolvedRepo),
                actionKind: finalActionKind,
                explicitPaths: deduplicatedPaths,
                stagesAll: bucket.stagesAll,
                stagesTrackedOnly: bucket.stagesTrackedOnly,
                includesWorkingTreeAction: finalIncludesWorkingTree,
                includesPush: finalIncludesPush,
                pushRemote: bucket.pushRemote,
                pushSourceRef: bucket.pushSourceRef,
                pushTargetBranch: bucket.pushTargetBranch,
                hasPrecedingWriteOrCommitSteps: bucket.hasPrecedingWriteOrCommitSteps
            )
        }
        return targets
    }

    public static func extractInspectableGitRepo(
        command: String?,
        fallbackCwd: String
    ) -> ApprovalGitDiffTarget? {
        let targets = extractInspectableGitRepos(command: command, fallbackCwd: fallbackCwd)
        guard !targets.isEmpty else { return nil }
        if targets.count == 1 { return targets[0] }
        return targets.max { lhs, rhs in
            actionPriority(lhs.actionKind) < actionPriority(rhs.actionKind)
        }
    }

    /// 并发加载单仓或多仓审批改动快照；多仓时按物理 `repoRoot` 归一化去重合并并消歧仓名。
    public static func loadMultiRepoChanges(
        targets: [ApprovalGitDiffTarget],
        maxFiles: Int = 60,
        maxLinesPerFile: Int = 260
    ) async -> ApprovalRepoDiffSnapshot {
        let fileLimit = max(1, maxFiles)
        let lineLimit = max(1, maxLinesPerFile)
        guard !targets.isEmpty else {
            return ApprovalRepoDiffSnapshot(
                repoPath: "",
                repoDisplayName: "仓库",
                scopeLabel: "本次待提交改动",
                commitSummary: nil,
                files: [],
                emptyReason: "未检测到可检视的 Git 仓库",
                totalFileCount: 0,
                maxLinesPerFileLimit: lineLimit,
                repoGroups: []
            )
        }

        // 先并发解析每个 target 的物理 repoRoot，合并实际指向同一仓库的多个命令 target（如 cd repo/sub && cd repo）。
        let resolvedRoots: [(Int, String)] = await withTaskGroup(of: (Int, String).self) { group in
            for (index, target) in targets.enumerated() {
                group.addTask {
                    let res = await FileDiffReader.runGit(
                        cwd: target.repoPath,
                        arguments: ["rev-parse", "--show-toplevel"]
                    )
                    if res.exitCode == 0 {
                        let raw = res.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !raw.isEmpty {
                            return (index, normalizePath(raw))
                        }
                    }
                    return (index, normalizePath(target.repoPath))
                }
            }
            var collected: [(Int, String)] = []
            collected.reserveCapacity(targets.count)
            for await entry in group {
                collected.append(entry)
            }
            return collected.sorted { $0.0 < $1.0 }
        }

        var mergedOrder: [String] = []
        var mergedTargetsByKey: [String: ApprovalGitDiffTarget] = [:]
        for (index, resolvedRoot) in resolvedRoots {
            let incoming = targets[index]
            let key = canonicalPathForPrefixComparison(resolvedRoot)
            if let existing = mergedTargetsByKey[key] {
                var mergedPaths = existing.explicitPaths
                var seen = Set(mergedPaths)
                for p in incoming.explicitPaths where seen.insert(p).inserted {
                    mergedPaths.append(p)
                }
                let combinedWorking = existing.includesWorkingTreeAction || incoming.includesWorkingTreeAction
                let combinedPush = existing.includesPush || incoming.includesPush
                let combinedKind: ApprovalGitActionKind = {
                    if combinedPush && !combinedWorking { return .push }
                    return actionPriority(incoming.actionKind) > actionPriority(existing.actionKind)
                        ? incoming.actionKind
                        : existing.actionKind
                }()
                mergedTargetsByKey[key] = ApprovalGitDiffTarget(
                    repoPath: existing.repoPath,
                    repoDisplayName: existing.repoDisplayName,
                    actionKind: combinedKind,
                    explicitPaths: mergedPaths,
                    stagesAll: existing.stagesAll || incoming.stagesAll,
                    stagesTrackedOnly: existing.stagesTrackedOnly || incoming.stagesTrackedOnly,
                    includesWorkingTreeAction: combinedWorking,
                    includesPush: combinedPush,
                    pushRemote: incoming.pushRemote ?? existing.pushRemote,
                    pushSourceRef: incoming.pushSourceRef ?? existing.pushSourceRef,
                    pushTargetBranch: incoming.pushTargetBranch ?? existing.pushTargetBranch,
                    hasPrecedingWriteOrCommitSteps: existing.hasPrecedingWriteOrCommitSteps || incoming.hasPrecedingWriteOrCommitSteps
                )
            } else {
                mergedOrder.append(key)
                let adjustedRepoPath = resolvedRoot.isEmpty ? incoming.repoPath : resolvedRoot
                mergedTargetsByKey[key] = ApprovalGitDiffTarget(
                    repoPath: adjustedRepoPath,
                    repoDisplayName: meaningfulRepoDisplayName(from: adjustedRepoPath),
                    actionKind: incoming.actionKind,
                    explicitPaths: incoming.explicitPaths,
                    stagesAll: incoming.stagesAll,
                    stagesTrackedOnly: incoming.stagesTrackedOnly,
                    includesWorkingTreeAction: incoming.includesWorkingTreeAction,
                    includesPush: incoming.includesPush,
                    pushRemote: incoming.pushRemote,
                    pushSourceRef: incoming.pushSourceRef,
                    pushTargetBranch: incoming.pushTargetBranch,
                    hasPrecedingWriteOrCommitSteps: incoming.hasPrecedingWriteOrCommitSteps
                )
            }
        }

        let mergedTargets = mergedOrder.compactMap { mergedTargetsByKey[$0] }
        guard mergedTargets.count > 1 else {
            let singleTarget = mergedTargets[0]
            let single = await loadRepoChanges(
                target: singleTarget,
                maxFiles: fileLimit,
                maxLinesPerFile: lineLimit
            )
            let enrichedFiles = single.files.map { item in
                let repoRel = item.repoRelativePath ?? item.relativePath
                return ApprovalChangedFileItem(
                    relativePath: item.relativePath,
                    statusCode: item.statusCode,
                    addedCount: item.addedCount,
                    removedCount: item.removedCount,
                    preview: item.preview,
                    repoRoot: item.repoRoot ?? single.repoPath,
                    repoDisplayName: item.repoDisplayName ?? single.repoDisplayName,
                    repoRelativePath: repoRel,
                    isCommitted: item.isCommitted
                )
            }
            let singleGroup = ApprovalRepoDiffGroup(
                repoRoot: single.repoPath,
                repoDisplayName: single.repoDisplayName,
                scopeLabel: single.scopeLabel,
                commitSummary: single.commitSummary,
                pushTargetLabel: single.pushTargetLabel,
                emptyReason: single.emptyReason,
                hiddenNoiseFileCount: single.hiddenNoiseFileCount,
                prePushWarning: single.prePushWarning,
                totalFileCount: single.totalFileCount,
                addedLines: enrichedFiles.reduce(0) { $0 + $1.addedCount },
                deletedLines: enrichedFiles.reduce(0) { $0 + $1.removedCount }
            )
            return ApprovalRepoDiffSnapshot(
                repoPath: single.repoPath,
                repoDisplayName: single.repoDisplayName,
                scopeLabel: single.scopeLabel,
                commitSummary: single.commitSummary,
                files: enrichedFiles,
                emptyReason: single.emptyReason,
                totalFileCount: single.totalFileCount,
                maxLinesPerFileLimit: single.maxLinesPerFileLimit,
                hiddenNoiseFileCount: single.hiddenNoiseFileCount,
                prePushWarning: single.prePushWarning,
                pushTargetLabel: single.pushTargetLabel,
                repoGroups: [singleGroup]
            )
        }

        // 多仓并发拉取（按原命令出现顺序汇总）
        let indexedSnapshots: [(Int, ApprovalRepoDiffSnapshot)] = await withTaskGroup(
            of: (Int, ApprovalRepoDiffSnapshot).self
        ) { group in
            for (index, target) in mergedTargets.enumerated() {
                group.addTask {
                    let snap = await loadRepoChanges(
                        target: target,
                        maxFiles: fileLimit,
                        maxLinesPerFile: lineLimit
                    )
                    return (index, snap)
                }
            }
            var collected: [(Int, ApprovalRepoDiffSnapshot)] = []
            collected.reserveCapacity(mergedTargets.count)
            for await entry in group {
                collected.append(entry)
            }
            return collected.sorted { $0.0 < $1.0 }
        }

        let snapshots = indexedSnapshots.map(\.1)
        let disambiguatedNames = disambiguateRepoDisplayNames(for: snapshots.map(\.repoPath))

        // 若各仓总文件数超过 fileLimit，按轮询保证每仓至少展示前面文件不被大仓挤光。
        var perRepoSelectedCounts = Array(repeating: 0, count: snapshots.count)
        let totalLoadedAvailable = snapshots.reduce(0) { $0 + $1.files.count }
        if totalLoadedAvailable <= fileLimit {
            for idx in snapshots.indices {
                perRepoSelectedCounts[idx] = snapshots[idx].files.count
            }
        } else {
            var remaining = fileLimit
            var progressed = true
            while remaining > 0 && progressed {
                progressed = false
                for idx in snapshots.indices {
                    if remaining == 0 { break }
                    if perRepoSelectedCounts[idx] < snapshots[idx].files.count {
                        perRepoSelectedCounts[idx] += 1
                        remaining -= 1
                        progressed = true
                    }
                }
            }
        }

        var mergedFiles: [ApprovalChangedFileItem] = []
        var repoGroups: [ApprovalRepoDiffGroup] = []
        var commitLines: [String] = []
        var pushLabels: [String] = []
        var warningLines: [String] = []
        var emptyReasons: [String] = []
        var totalFileCount = 0
        var totalHiddenNoise = 0
        var allPurePush = true
        var anyPush = false
        var anyWorkingTree = false

        for (idx, snap) in snapshots.enumerated() {
            let target = mergedTargets[idx]
            let displayName = disambiguatedNames[snap.repoPath] ?? snap.repoDisplayName
            let takeCount = perRepoSelectedCounts[idx]
            let keptItems = snap.files.prefix(takeCount)

            var groupAdded = 0
            var groupDeleted = 0
            for rawItem in keptItems {
                let repoRel = rawItem.repoRelativePath ?? rawItem.relativePath
                let displayPath = "\(displayName)/\(repoRel)"
                let adjustedPreview = FileDiffPreview(
                    relativePath: displayPath,
                    lines: rawItem.preview.lines,
                    addedCount: rawItem.preview.addedCount,
                    removedCount: rawItem.preview.removedCount,
                    isTruncated: rawItem.preview.isTruncated,
                    isUntracked: rawItem.preview.isUntracked,
                    emptyReason: rawItem.preview.emptyReason
                )
                mergedFiles.append(
                    ApprovalChangedFileItem(
                        relativePath: displayPath,
                        statusCode: rawItem.statusCode,
                        addedCount: rawItem.addedCount,
                        removedCount: rawItem.removedCount,
                        preview: adjustedPreview,
                        repoRoot: snap.repoPath,
                        repoDisplayName: displayName,
                        repoRelativePath: repoRel,
                        isCommitted: rawItem.isCommitted
                    )
                )
                groupAdded += rawItem.addedCount
                groupDeleted += rawItem.removedCount
            }

            repoGroups.append(
                ApprovalRepoDiffGroup(
                    repoRoot: snap.repoPath,
                    repoDisplayName: displayName,
                    scopeLabel: snap.scopeLabel,
                    commitSummary: snap.commitSummary,
                    pushTargetLabel: snap.pushTargetLabel,
                    emptyReason: snap.emptyReason,
                    hiddenNoiseFileCount: snap.hiddenNoiseFileCount,
                    prePushWarning: snap.prePushWarning,
                    totalFileCount: snap.totalFileCount,
                    addedLines: groupAdded,
                    deletedLines: groupDeleted
                )
            )

            totalFileCount += snap.totalFileCount
            totalHiddenNoise += snap.hiddenNoiseFileCount

            if let summary = nonEmptyTrimmed(snap.commitSummary) {
                commitLines.append("[\(displayName)] \(summary)")
            }
            if let pushLabel = nonEmptyTrimmed(snap.pushTargetLabel) {
                pushLabels.append("[\(displayName)] \(pushLabel)")
            }
            if let warning = nonEmptyTrimmed(snap.prePushWarning) {
                warningLines.append("[\(displayName)] \(warning)")
            }
            if let reason = nonEmptyTrimmed(snap.emptyReason) {
                emptyReasons.append("[\(displayName)] \(reason)")
            }

            if !(target.includesPush && !target.includesWorkingTreeAction) {
                allPurePush = false
            }
            if target.includesPush {
                anyPush = true
            }
            if target.includesWorkingTreeAction {
                anyWorkingTree = true
            }
        }

        let scopeLabel: String
        if allPurePush {
            scopeLabel = "多仓待推送"
        } else if anyPush && anyWorkingTree {
            scopeLabel = "多仓提交并推送改动"
        } else {
            scopeLabel = "多仓改动"
        }

        let mergedCommitSummary = commitLines.isEmpty ? nil : commitLines.joined(separator: "\n")
        let mergedPushTargetLabel = pushLabels.isEmpty ? nil : pushLabels.joined(separator: " · ")
        let mergedWarning: String? = {
            if warningLines.isEmpty { return nil }
            if warningLines.count == 1 { return warningLines[0] }
            return warningLines.joined(separator: "\n")
        }()
        let mergedEmptyReason: String? = mergedFiles.isEmpty
            ? (emptyReasons.isEmpty ? "所选仓库暂无可展示的改动" : emptyReasons.joined(separator: "；"))
            : nil

        return ApprovalRepoDiffSnapshot(
            repoPath: snapshots[0].repoPath,
            repoDisplayName: "\(repoGroups.count) 个仓库",
            scopeLabel: scopeLabel,
            commitSummary: mergedCommitSummary,
            files: mergedFiles,
            emptyReason: mergedEmptyReason,
            totalFileCount: max(mergedFiles.count, totalFileCount),
            maxLinesPerFileLimit: lineLimit,
            hiddenNoiseFileCount: totalHiddenNoise,
            prePushWarning: mergedWarning,
            pushTargetLabel: mergedPushTargetLabel,
            repoGroups: repoGroups
        )
    }

    public static func loadRepoChanges(
        target: ApprovalGitDiffTarget,
        maxFiles: Int = 12,
        maxLinesPerFile: Int = 80
    ) async -> ApprovalRepoDiffSnapshot {
        await Task.detached(priority: .userInitiated) {
            let fileLimit = max(1, maxFiles)
            let lineLimit = max(1, maxLinesPerFile)
            let scopeLabel: String
            if target.includesPush && !target.includesWorkingTreeAction {
                scopeLabel = "即将推送的提交改动"
            } else if target.includesPush && target.includesWorkingTreeAction {
                scopeLabel = "本次提交并推送改动"
            } else {
                scopeLabel = "本次待提交改动"
            }

            let topLevelResult = await FileDiffReader.runGit(
                cwd: target.repoPath,
                arguments: ["rev-parse", "--show-toplevel"]
            )
            guard topLevelResult.exitCode == 0 else {
                let reason = topLevelResult.timedOut
                    ? "读取仓库改动超时，请稍后重试"
                    : "当前目录不是有效的 Git 仓库"
                return ApprovalRepoDiffSnapshot(
                    repoPath: target.repoPath,
                    repoDisplayName: target.repoDisplayName,
                    scopeLabel: scopeLabel,
                    commitSummary: nil,
                    files: [],
                    emptyReason: reason,
                    totalFileCount: 0,
                    maxLinesPerFileLimit: lineLimit,
                    hiddenNoiseFileCount: 0
                )
            }

            let rawTopLevel = topLevelResult.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            let repoRoot = rawTopLevel.isEmpty ? target.repoPath : rawTopLevel

            // Case 1: Pure `git push` — always inspect target ref / @{u}..HEAD / merge-base fallback, never dirty worktree noise.
            if target.includesPush && !target.includesWorkingTreeAction {
                let pushResult = await loadPendingPushSections(repoRoot: repoRoot, target: target)
                let items = buildPushItems(
                    sections: Array(pushResult.sections.prefix(fileLimit)),
                    lineLimit: lineLimit,
                    repoRoot: repoRoot,
                    repoDisplayName: target.repoDisplayName
                )
                let prePushWarning = resolvePrePushWarning(
                    target: target,
                    hasPreviewItems: !items.isEmpty
                )
                let emptyReason: String?
                if items.isEmpty {
                    emptyReason = prePushWarning ?? "当前分支暂无待推送的文件改动"
                } else {
                    emptyReason = nil
                }
                return ApprovalRepoDiffSnapshot(
                    repoPath: repoRoot,
                    repoDisplayName: target.repoDisplayName,
                    scopeLabel: "即将推送的提交改动",
                    commitSummary: pushResult.commitSummary,
                    files: items,
                    emptyReason: emptyReason,
                    totalFileCount: pushResult.sections.count,
                    maxLinesPerFileLimit: lineLimit,
                    hiddenNoiseFileCount: 0,
                    prePushWarning: prePushWarning,
                    pushTargetLabel: pushResult.pushTargetLabel
                )
            }

            let statusResult = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"]
            )
            let entries = statusResult.exitCode == 0 ? parsePorcelainEntries(statusResult.stdout) : []

            let selectedEntries: [PorcelainEntry]
            let hiddenNoiseFileCount: Int
            let preferCachedDiff: Bool

            if !target.explicitPaths.isEmpty && !target.stagesAll {
                // Case 2: Explicit pathspecs
                let normalizedExplicit = target.explicitPaths.compactMap {
                    normalizeRepoRelativePath($0, targetRepoPath: target.repoPath, repoRoot: repoRoot)
                }
                let includeStaged = target.actionKind == .commit || target.includesPush
                let matched = entries.filter { entry in
                    if includeStaged && entry.isStaged {
                        return true
                    }
                    return normalizedExplicit.contains { explicit in
                        entry.relativePath == explicit || entry.relativePath.hasPrefix(explicit + "/")
                    }
                }
                selectedEntries = sortTrackedBeforeUntracked(matched)
                hiddenNoiseFileCount = 0
                preferCachedDiff = false
            } else if target.stagesTrackedOnly && !target.stagesAll {
                // Case 3: Tracked-only (`git commit -am` / `git add -u`)
                selectedEntries = entries.filter(\.isTracked)
                hiddenNoiseFileCount = 0
                preferCachedDiff = false
            } else if !target.stagesAll && (target.actionKind == .commit || target.includesPush) {
                // Case 4: `git commit` (or `git commit && git push`) with no explicit paths / stagesAll / stagesTrackedOnly
                let stagedEntries = entries.filter(\.isStaged)
                if !stagedEntries.isEmpty {
                    selectedEntries = stagedEntries
                    hiddenNoiseFileCount = 0
                    preferCachedDiff = true
                } else {
                    var noiseCount = 0
                    let filtered = entries.filter { entry in
                        if entry.isUntracked && isNoiseUntrackedPath(entry.relativePath) {
                            noiseCount += 1
                            return false
                        }
                        return true
                    }
                    selectedEntries = sortTrackedBeforeUntracked(filtered)
                    hiddenNoiseFileCount = noiseCount
                    preferCachedDiff = false
                }
            } else {
                // Case 5: Wildcard staging (`git add .` / `-A`) or other write subcommands
                var noiseCount = 0
                let filtered = entries.filter { entry in
                    if entry.isUntracked && isNoiseUntrackedPath(entry.relativePath) {
                        noiseCount += 1
                        return false
                    }
                    return true
                }
                selectedEntries = sortTrackedBeforeUntracked(filtered)
                hiddenNoiseFileCount = noiseCount
                preferCachedDiff = false
            }

            var items = await buildWorkingTreeItems(
                entries: Array(selectedEntries.prefix(fileLimit)),
                repoRoot: repoRoot,
                lineLimit: lineLimit,
                preferCachedDiff: preferCachedDiff
            )
            var totalCount = selectedEntries.count
            var commitSummary: String? = nil
            var pushTargetLabel: String? = nil

            if target.includesPush || (target.actionKind == .push && selectedEntries.isEmpty) {
                let pushResult = await loadPendingPushSections(repoRoot: repoRoot, target: target)
                commitSummary = pushResult.commitSummary
                pushTargetLabel = pushResult.pushTargetLabel
                let existingPaths = Set(selectedEntries.map(\.relativePath))
                let extraSections = pushResult.sections.filter { !existingPaths.contains($0.relativePath) }
                totalCount += extraSections.count
                if items.count < fileLimit && !extraSections.isEmpty {
                    let remaining = fileLimit - items.count
                    let pushItems = buildPushItems(
                        sections: Array(extraSections.prefix(remaining)),
                        lineLimit: lineLimit,
                        repoRoot: repoRoot,
                        repoDisplayName: target.repoDisplayName
                    )
                    items.append(contentsOf: pushItems)
                }
            }

            let effectiveScopeLabel: String
            if target.actionKind == .push && !target.includesPush && selectedEntries.isEmpty {
                effectiveScopeLabel = "即将推送的提交改动"
            } else {
                effectiveScopeLabel = scopeLabel
            }

            let prePushWarning = resolvePrePushWarning(
                target: target,
                hasPreviewItems: !items.isEmpty
            )

            let emptyReason: String?
            if items.isEmpty {
                if let prePushWarning {
                    emptyReason = prePushWarning
                } else if target.includesPush {
                    emptyReason = "暂无待提交或待推送的文件改动"
                } else if target.actionKind == .push && !target.includesPush {
                    emptyReason = "当前分支暂无待推送的文件改动"
                } else {
                    emptyReason = "工作区干净，暂无未提交的代码改动"
                }
            } else {
                emptyReason = nil
            }

            return ApprovalRepoDiffSnapshot(
                repoPath: repoRoot,
                repoDisplayName: target.repoDisplayName,
                scopeLabel: effectiveScopeLabel,
                commitSummary: commitSummary,
                files: items,
                emptyReason: emptyReason,
                totalFileCount: totalCount,
                maxLinesPerFileLimit: lineLimit,
                hiddenNoiseFileCount: hiddenNoiseFileCount,
                prePushWarning: prePushWarning,
                pushTargetLabel: pushTargetLabel
            )
        }.value
    }

    // MARK: - Private Helpers

    private static func actionPriority(_ kind: ApprovalGitActionKind) -> Int {
        switch kind {
        case .stageOrWrite: return 1
        case .commit: return 2
        case .push: return 3
        }
    }

    fileprivate static func meaningfulRepoDisplayName(from repoPath: String) -> String {
        let components = URL(fileURLWithPath: repoPath)
            .standardizedFileURL
            .pathComponents
            .filter { $0 != "/" && !$0.isEmpty }
        return components.last(where: { $0.lowercased() != "workdir" })
            ?? "仓库"
    }

    /// 为多个仓库路径生成尽量简短且互不冲突的展示名；重名时自动补上级目录（如 `alpha/app`、`beta/app`）。
    static func disambiguateRepoDisplayNames(for repoRoots: [String]) -> [String: String] {
        var uniqueRoots: [String] = []
        var seen: Set<String> = []
        for root in repoRoots where seen.insert(root).inserted {
            uniqueRoots.append(root)
        }
        guard !uniqueRoots.isEmpty else { return [:] }

        func filteredComponents(for path: String) -> [String] {
            URL(fileURLWithPath: path)
                .standardizedFileURL
                .pathComponents
                .filter { $0 != "/" && !$0.isEmpty && $0.lowercased() != "workdir" }
        }

        var partsByRoot: [String: [String]] = [:]
        var depthByRoot: [String: Int] = [:]
        for root in uniqueRoots {
            partsByRoot[root] = filteredComponents(for: root)
            depthByRoot[root] = 1
        }

        func candidateName(for root: String) -> String {
            let parts = partsByRoot[root] ?? []
            guard !parts.isEmpty else { return meaningfulRepoDisplayName(from: root) }
            let depth = min(parts.count, max(1, depthByRoot[root] ?? 1))
            return parts.suffix(depth).joined(separator: "/")
        }

        for _ in 0..<6 {
            var groups: [String: [String]] = [:]
            for root in uniqueRoots {
                groups[candidateName(for: root), default: []].append(root)
            }
            let collidingGroups = groups.values.filter { $0.count > 1 }
            guard !collidingGroups.isEmpty else { break }
            var expandedAny = false
            for group in collidingGroups {
                for root in group {
                    let maxDepth = partsByRoot[root]?.count ?? 1
                    let current = depthByRoot[root] ?? 1
                    if current < maxDepth {
                        depthByRoot[root] = current + 1
                        expandedAny = true
                    }
                }
            }
            if !expandedAny { break }
        }

        var result: [String: String] = [:]
        for root in uniqueRoots {
            result[root] = candidateName(for: root)
        }
        return result
    }

    private static func normalizePath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let expanded: String
        if trimmed == "~" {
            expanded = FileManager.default.homeDirectoryForCurrentUser.path
        } else if trimmed.hasPrefix("~/") {
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            let cleanHome = home.count > 1 && home.hasSuffix("/") ? String(home.dropLast()) : home
            expanded = cleanHome + String(trimmed.dropFirst())
        } else {
            expanded = trimmed
        }
        if expanded.count > 1 && expanded.hasSuffix("/") {
            return String(expanded.dropLast())
        }
        return expanded
    }

    private static func resolvePath(_ raw: String, base: String) -> String {
        let expanded = normalizePath(raw)
        guard !expanded.isEmpty else { return "" }
        if expanded.hasPrefix("/") {
            return URL(fileURLWithPath: expanded).standardizedFileURL.path
        }
        let cleanBase = normalizePath(base)
        guard !cleanBase.isEmpty else { return expanded }
        return URL(fileURLWithPath: cleanBase, isDirectory: true)
            .appendingPathComponent(expanded)
            .standardizedFileURL
            .path
    }

    private struct PorcelainEntry {
        let indexStatus: Character
        let workTreeStatus: Character
        let statusCode: String
        let relativePath: String

        var isUntracked: Bool {
            indexStatus == "?" && workTreeStatus == "?"
        }

        var isStaged: Bool {
            indexStatus != " " && indexStatus != "?"
        }

        var isTracked: Bool {
            !isUntracked
        }
    }

    private static func sortTrackedBeforeUntracked(_ entries: [PorcelainEntry]) -> [PorcelainEntry] {
        entries.filter(\.isTracked) + entries.filter(\.isUntracked)
    }

    private static func canonicalPathForPrefixComparison(_ rawPath: String) -> String {
        let normalized = normalizePath(rawPath)
        guard !normalized.isEmpty else { return "" }
        let resolved = URL(fileURLWithPath: normalized)
            .standardizedFileURL
            .resolvingSymlinksInPath()
            .path
        if resolved.hasPrefix("/private/var/") {
            return "/var/" + resolved.dropFirst("/private/var/".count)
        }
        if resolved == "/private/var" {
            return "/var"
        }
        if resolved.hasPrefix("/private/tmp/") {
            return "/tmp/" + resolved.dropFirst("/private/tmp/".count)
        }
        if resolved == "/private/tmp" {
            return "/tmp"
        }
        return resolved
    }

    private static func normalizeRepoRelativePath(
        _ rawPath: String,
        targetRepoPath: String,
        repoRoot: String
    ) -> String? {
        var trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        while trimmed.hasPrefix("./") {
            trimmed.removeFirst(2)
        }
        while trimmed.count > 1 && trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty else { return nil }

        let resolvedAbs = resolvePath(trimmed, base: targetRepoPath)
        let canonTarget = canonicalPathForPrefixComparison(resolvedAbs)
        let canonRoot = canonicalPathForPrefixComparison(repoRoot)

        var relative: String?
        if canonTarget == canonRoot {
            relative = ""
        } else if canonTarget.hasPrefix(canonRoot + "/") {
            relative = String(canonTarget.dropFirst(canonRoot.count + 1))
        } else if !trimmed.hasPrefix("/") {
            relative = trimmed
        }

        guard var result = relative else { return nil }
        while result.hasPrefix("./") {
            result.removeFirst(2)
        }
        while result.hasSuffix("/") {
            result.removeLast()
        }
        return result.isEmpty ? nil : result
    }

    private static func buildWorkingTreeItems(
        entries: [PorcelainEntry],
        repoRoot: String,
        lineLimit: Int,
        preferCachedDiff: Bool
    ) async -> [ApprovalChangedFileItem] {
        let repoName = meaningfulRepoDisplayName(from: repoRoot)
        var items: [ApprovalChangedFileItem] = []
        items.reserveCapacity(entries.count)

        for entry in entries {
            let preview: FileDiffPreview
            if entry.isUntracked {
                let fileURL = URL(fileURLWithPath: repoRoot).appendingPathComponent(entry.relativePath)
                preview = FileDiffReader.buildUntrackedPreview(
                    fileURL: fileURL,
                    relativePath: entry.relativePath,
                    maxLines: lineLimit,
                    treatAsUntracked: true
                )
            } else {
                let diffOutput = await loadTrackedFileDiff(
                    repoRoot: repoRoot,
                    relativePath: entry.relativePath,
                    cachedOnly: preferCachedDiff
                )
                preview = GitDiffParser.parse(
                    diffOutput,
                    relativePath: entry.relativePath,
                    maxLines: lineLimit
                )
            }
            items.append(
                ApprovalChangedFileItem(
                    relativePath: entry.relativePath,
                    statusCode: entry.statusCode,
                    addedCount: preview.addedCount,
                    removedCount: preview.removedCount,
                    preview: preview,
                    repoRoot: repoRoot,
                    repoDisplayName: repoName,
                    repoRelativePath: entry.relativePath,
                    isCommitted: false
                )
            )
        }
        return items
    }

    private static func buildPushItems(
        sections: [(relativePath: String, statusCode: String, rawSection: String)],
        lineLimit: Int,
        repoRoot: String? = nil,
        repoDisplayName: String? = nil
    ) -> [ApprovalChangedFileItem] {
        sections.map { section in
            let preview = GitDiffParser.parse(
                section.rawSection,
                relativePath: section.relativePath,
                maxLines: lineLimit
            )
            return ApprovalChangedFileItem(
                relativePath: section.relativePath,
                statusCode: section.statusCode,
                addedCount: preview.addedCount,
                removedCount: preview.removedCount,
                preview: preview,
                repoRoot: repoRoot,
                repoDisplayName: repoDisplayName ?? repoRoot.map { meaningfulRepoDisplayName(from: $0) },
                repoRelativePath: section.relativePath,
                isCommitted: true
            )
        }
    }

    private static func resolvePrePushWarning(
        target: ApprovalGitDiffTarget,
        hasPreviewItems: Bool
    ) -> String? {
        guard target.includesPush && target.hasPrecedingWriteOrCommitSteps else {
            return nil
        }
        if hasPreviewItems {
            return "这条命令会在推送前先修改或合并文件，实际推上去的内容可能多于上方预览；建议先核对命令，或点「退回拆步」先改完再推。"
        }
        return "这条命令会在推送前先改写或合并文件，改动还没落盘所以暂时看不到 Diff；请核对下方命令，或点「退回拆步」先改完再推。"
    }

    private static func loadPendingPushSections(
        repoRoot: String,
        target: ApprovalGitDiffTarget? = nil
    ) async -> (
        commitSummary: String?,
        sections: [(relativePath: String, statusCode: String, rawSection: String)],
        pushTargetLabel: String?
    ) {
        let srcRef = nonEmptyTrimmed(target?.pushSourceRef) ?? "HEAD"
        let remote = nonEmptyTrimmed(target?.pushRemote)
        let targetBranch = nonEmptyTrimmed(target?.pushTargetBranch)

        let commitSummary: String?
        let rawMultiDiff: String
        let pushTargetLabel: String?

        // Step 1: If explicit remote + targetBranch exist as a remote-tracking ref, diff directly against it.
        if let remote, let targetBranch {
            let remoteTrackingRef = "refs/remotes/\(remote)/\(targetBranch)"
            let verifyRemote = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["rev-parse", "--verify", "--quiet", remoteTrackingRef]
            )
            if verifyRemote.exitCode == 0 {
                let range = "\(remoteTrackingRef)..\(srcRef)"
                let logRes = await FileDiffReader.runGit(
                    cwd: repoRoot,
                    arguments: ["log", "--oneline", "-n", "5", range]
                )
                commitSummary = logRes.exitCode == 0 ? nonEmptyTrimmed(logRes.stdout) : nil
                let diffRes = await FileDiffReader.runGit(
                    cwd: repoRoot,
                    arguments: ["-c", "core.quotePath=false", "diff", "--no-color", "-U3", range]
                )
                rawMultiDiff = diffRes.exitCode == 0 ? diffRes.stdout : ""
                pushTargetLabel = "\(remote)/\(targetBranch)"
                return (commitSummary, splitMultiFileUnifiedDiff(rawMultiDiff), pushTargetLabel)
            }
        }

        // Step 2: Check upstream tracking @{u}..srcRef (default HEAD).
        let upstreamRange = "@{u}..\(srcRef)"
        let upstreamLog = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["log", "--oneline", "-n", "5", upstreamRange]
        )
        if upstreamLog.exitCode == 0 {
            let upstreamNameRes = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]
            )
            let upstreamShortName = upstreamNameRes.exitCode == 0
                ? nonEmptyTrimmed(upstreamNameRes.stdout)
                : nil
            let fallbackLabel: String? = remote.map { r in
                targetBranch.map { "\(r)/\($0)" } ?? r
            } ?? targetBranch
            commitSummary = nonEmptyTrimmed(upstreamLog.stdout)
            let diffRes = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["-c", "core.quotePath=false", "diff", "--no-color", "-U3", upstreamRange]
            )
            rawMultiDiff = diffRes.exitCode == 0 ? diffRes.stdout : ""
            pushTargetLabel = upstreamShortName ?? fallbackLabel
            return (commitSummary, splitMultiFileUnifiedDiff(rawMultiDiff), pushTargetLabel)
        }

        // Step 3: New remote branch / no upstream — find merge-base against common base refs.
        var candidateRefs: [String] = []
        if let remote {
            candidateRefs.append("\(remote)/master")
            candidateRefs.append("\(remote)/main")
        }
        candidateRefs.append(contentsOf: ["origin/master", "origin/main", "master", "main"])
        var seenRefs = Set<String>()
        let uniqueCandidates = candidateRefs.filter { seenRefs.insert($0).inserted }

        let srcShaRes = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["rev-parse", "--verify", "--quiet", srcRef]
        )
        let srcSha = srcShaRes.exitCode == 0 ? nonEmptyTrimmed(srcShaRes.stdout) : nil

        let explicitTargetLabel: String? = {
            if let remote, let targetBranch {
                return "\(remote)/\(targetBranch)"
            }
            return targetBranch ?? remote
        }()

        for candidate in uniqueCandidates {
            let verifyBase = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["rev-parse", "--verify", "--quiet", candidate]
            )
            guard verifyBase.exitCode == 0 else { continue }
            let mergeBaseRes = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["merge-base", candidate, srcRef]
            )
            guard mergeBaseRes.exitCode == 0,
                  let mergeBase = nonEmptyTrimmed(mergeBaseRes.stdout) else {
                continue
            }
            if let srcSha, mergeBase == srcSha {
                continue
            }
            let range = "\(mergeBase)..\(srcRef)"
            let logRes = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["log", "--oneline", "-n", "5", range]
            )
            let diffRes = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["-c", "core.quotePath=false", "diff", "--no-color", "-U3", range]
            )
            if diffRes.exitCode == 0 {
                let summary = logRes.exitCode == 0 ? nonEmptyTrimmed(logRes.stdout) : nil
                return (
                    summary,
                    splitMultiFileUnifiedDiff(diffRes.stdout),
                    explicitTargetLabel ?? candidate
                )
            }
        }

        // Step 4: Final fallback — show HEAD (or srcRef).
        let headLog = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["log", "--oneline", "-n", "3", srcRef]
        )
        commitSummary = headLog.exitCode == 0 ? nonEmptyTrimmed(headLog.stdout) : nil
        let showRes = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["-c", "core.quotePath=false", "show", "--no-color", "-U3", "--format=", srcRef]
        )
        rawMultiDiff = showRes.exitCode == 0 ? showRes.stdout : ""
        return (commitSummary, splitMultiFileUnifiedDiff(rawMultiDiff), explicitTargetLabel)
    }

    private static func parseGitPushArgs(
        _ args: [String]
    ) -> (remote: String?, sourceRef: String?, targetBranch: String?) {
        let valueFlags: Set<String> = [
            "-o", "--push-option", "--repo", "--receive-pack", "--exec", "--recurse-submodules",
        ]
        var positionals: [String] = []
        var afterDoubleDash = false
        var i = 0
        while i < args.count {
            let tok = args[i]
            if let nextIdx = skipShellRedirection(args: args, index: i) {
                i = nextIdx
                continue
            }
            if !afterDoubleDash {
                if tok == "--" {
                    afterDoubleDash = true
                    i += 1
                    continue
                }
                if valueFlags.contains(tok) {
                    i += 2
                    continue
                }
                if tok.hasPrefix("-o"), tok.count > 2, !tok.hasPrefix("--") {
                    i += 1
                    continue
                }
                if tok.hasPrefix("-") {
                    i += 1
                    continue
                }
            }
            positionals.append(tok)
            i += 1
        }

        let remote = positionals.first.flatMap { nonEmptyTrimmed($0) }
        guard positionals.count >= 2 else {
            return (remote, nil, nil)
        }

        var refspec = positionals[1].trimmingCharacters(in: .whitespacesAndNewlines)
        if refspec.hasPrefix("+") {
            refspec.removeFirst()
        }
        guard !refspec.isEmpty else {
            return (remote, nil, nil)
        }

        let stripHeadsPrefix: (String) -> String = { raw in
            if raw.hasPrefix("refs/heads/") {
                return String(raw.dropFirst("refs/heads/".count))
            }
            return raw
        }

        if let colonIndex = refspec.firstIndex(of: ":") {
            let rawSrc = String(refspec[..<colonIndex]).trimmingCharacters(in: .whitespacesAndNewlines)
            let rawDst = String(refspec[refspec.index(after: colonIndex)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceRef = rawSrc.isEmpty ? "HEAD" : rawSrc
            let cleanedDst = stripHeadsPrefix(rawDst)
            let targetBranch = cleanedDst.isEmpty ? nil : cleanedDst
            return (remote, sourceRef, targetBranch)
        }

        if refspec.uppercased() == "HEAD" {
            return (remote, "HEAD", nil)
        }
        let cleaned = stripHeadsPrefix(refspec)
        return (remote, refspec, cleaned.isEmpty ? nil : cleaned)
    }

    private static func segmentHasWriteOrCommitMutation(
        segment: String,
        tokens: [String]
    ) -> Bool {
        if hasUnquotedFileRedirection(segment) {
            return true
        }

        var idx = 0
        while idx < tokens.count {
            let tok = tokens[idx]
            if tok == "env" || tok == "rtk" || tok == "sudo" {
                idx += 1
                continue
            }
            if tok.contains("="), !tok.hasPrefix("-"), !tok.hasPrefix("/") {
                idx += 1
                continue
            }
            break
        }
        guard idx < tokens.count else { return false }
        let cmdToken = tokens[idx]
        let baseName = URL(fileURLWithPath: cmdToken).lastPathComponent.lowercased()

        // 注意：`git add` / `git commit` 只打包磁盘已有改动（审阅窗已直接读取工作区/暂存区 Diff），
        // 允许用户在确认 Diff 后一键放行 `commit && push` 合并命令，不再误报为「未落盘改文件脚本」。
        let mutatingGitSubcommands: Set<String> = [
            "cherry-pick", "merge", "rebase",
            "am", "apply", "reset", "revert", "rm", "mv",
        ]
        if baseName == "git",
           let gitCmd = parseGitCommand(tokens: tokens, baseDir: ""),
           mutatingGitSubcommands.contains(gitCmd.subcommand) {
            return true
        }

        let tempSafeTools: Set<String> = ["rm", "mkdir", "touch", "tee"]
        if tempSafeTools.contains(baseName) {
            let pathArgs = tokens[(idx + 1)...].filter { !$0.hasPrefix("-") && !$0.isEmpty }
            if !pathArgs.isEmpty && pathArgs.allSatisfy(isEphemeralTempPath) {
                return false
            }
            return true
        }

        let mutatingTools: Set<String> = [
            "cp", "mv", "apply_patch", "patch",
            "python", "python3", "node", "ruby",
        ]
        if mutatingTools.contains(baseName) {
            return true
        }
        if baseName.hasPrefix("python3.") || baseName.hasPrefix("python2.") {
            return true
        }

        if baseName == "sed" {
            return tokens[(idx + 1)...].contains { tok in
                tok == "-i" || tok == "--in-place" || tok.hasPrefix("-i") || tok.hasPrefix("--in-place=")
            }
        }
        if baseName == "perl" {
            return tokens[(idx + 1)...].contains { tok in
                if tok == "-i" || tok.hasPrefix("-i") { return true }
                if tok.hasPrefix("-"), !tok.hasPrefix("--"), tok.contains("i") {
                    return true
                }
                return false
            }
        }
        return false
    }

    private static func isEphemeralTempPath(_ raw: String) -> Bool {
        let stripped = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        if stripped.isEmpty { return false }
        if stripped == "/dev/null" { return true }
        if stripped == "/tmp" || stripped.hasPrefix("/tmp/") { return true }
        if stripped == "/private/tmp" || stripped.hasPrefix("/private/tmp/") { return true }
        if stripped.hasPrefix("/var/folders/") { return true }
        if stripped == "$TMPDIR" || stripped.hasPrefix("$TMPDIR/") { return true }
        if stripped == "${TMPDIR}" || stripped.hasPrefix("${TMPDIR}/") { return true }
        if stripped == "$TMP" || stripped.hasPrefix("$TMP/") { return true }
        if stripped == "${TMP}" || stripped.hasPrefix("${TMP}/") { return true }
        return false
    }

    private static func hasUnquotedFileRedirection(_ segment: String) -> Bool {
        let chars = Array(segment)
        var quote: Character? = nil
        var escaped = false
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if escaped {
                escaped = false
                i += 1
                continue
            }
            if ch == "\\", quote != "'" {
                escaped = true
                i += 1
                continue
            }
            if let q = quote {
                if ch == q { quote = nil }
                i += 1
                continue
            }
            if ch == "'" || ch == "\"" {
                quote = ch
                i += 1
                continue
            }
            if ch == ">" {
                // Skip fd duplications like 2>&1 / >&2
                var nextIdx = i + 1
                if nextIdx < chars.count && chars[nextIdx] == ">" {
                    nextIdx += 1
                }
                if nextIdx < chars.count && chars[nextIdx] == "&" {
                    i = nextIdx + 1
                    continue
                }
                while nextIdx < chars.count && chars[nextIdx].isWhitespace {
                    nextIdx += 1
                }
                var target = ""
                while nextIdx < chars.count && !chars[nextIdx].isWhitespace && chars[nextIdx] != ";" && chars[nextIdx] != "&" {
                    target.append(chars[nextIdx])
                    nextIdx += 1
                }
                if !isEphemeralTempPath(target) {
                    return true
                }
                i = nextIdx
                continue
            }
            i += 1
        }
        return false
    }

    fileprivate static func splitShellSegmentsForInspection(_ command: String) -> [String] {
        splitShellSegments(command)
    }

    fileprivate static func tokenizeShellWordsForInspection(_ segment: String) -> [String] {
        tokenizeShellWords(segment)
    }

    fileprivate static func parseGitCommandForInspection(
        tokens: [String],
        baseDir: String
    ) -> (subcommand: String, explicitDirectory: String?, rawExplicitDirectory: String?, subcommandArgs: [String])? {
        var idx = 0
        while idx < tokens.count {
            let tok = tokens[idx]
            if tok == "env" || tok == "rtk" {
                idx += 1
                continue
            }
            if tok.contains("="), !tok.hasPrefix("-"), !tok.hasPrefix("/") {
                idx += 1
                continue
            }
            break
        }
        guard idx < tokens.count else { return nil }
        let cmd = tokens[idx]
        guard cmd == "git" || cmd.hasSuffix("/git") else { return nil }
        idx += 1

        var explicitDirectory: String? = nil
        var rawExplicitDirectory: String? = nil
        let optionsWithValue: Set<String> = [
            "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix",
        ]

        while idx < tokens.count {
            let tok = tokens[idx]
            if tok == "-C" {
                if idx + 1 < tokens.count {
                    rawExplicitDirectory = tokens[idx + 1]
                    explicitDirectory = resolvePath(tokens[idx + 1], base: baseDir)
                    idx += 2
                    continue
                }
                break
            }
            if tok.hasPrefix("-C"), tok.count > 2 {
                let raw = String(tok.dropFirst(2))
                rawExplicitDirectory = raw
                explicitDirectory = resolvePath(raw, base: baseDir)
                idx += 1
                continue
            }
            if optionsWithValue.contains(tok) {
                idx += 2
                continue
            }
            if tok.hasPrefix("-") {
                idx += 1
                continue
            }
            return (tok.lowercased(), explicitDirectory, rawExplicitDirectory, Array(tokens[(idx + 1)...]))
        }
        return nil
    }

    private static func splitShellSegments(_ command: String) -> [String] {
        let normalized = command.replacingOccurrences(of: "\r\n", with: "\n")
        var segments: [String] = []
        var current = ""
        var quote: Character? = nil
        var escaped = false
        var pendingHeredocs: [String] = []
        var skippingHeredocBody = false
        let chars = Array(normalized)
        var i = 0

        while i < chars.count {
            if skippingHeredocBody {
                var line = ""
                while i < chars.count && chars[i] != "\n" {
                    line.append(chars[i])
                    i += 1
                }
                if i < chars.count && chars[i] == "\n" {
                    i += 1
                }
                let trimmedLine = line.trimmingCharacters(in: .whitespaces)
                if let expectedDelimiter = pendingHeredocs.first, trimmedLine == expectedDelimiter {
                    pendingHeredocs.removeFirst()
                    if pendingHeredocs.isEmpty {
                        skippingHeredocBody = false
                    }
                }
                continue
            }

            let ch = chars[i]
            if escaped {
                current.append(ch)
                escaped = false
                i += 1
                continue
            }
            if ch == "\\", quote != "'" {
                if i + 1 < chars.count && chars[i + 1] == "\n" {
                    // POSIX shell 续行符（\<newline>）：在词法切分阶段直接吞掉，避免残留 "\n" 幽灵 token 破坏后续 git/cd 识别
                    i += 2
                    continue
                }
                current.append(ch)
                escaped = true
                i += 1
                continue
            }
            if let q = quote {
                if ch == q {
                    quote = nil
                }
                current.append(ch)
                i += 1
                continue
            }
            if ch == "'" || ch == "\"" {
                quote = ch
                current.append(ch)
                i += 1
                continue
            }
            if ch == "(" && (i == 0 || chars[i - 1] != "$") {
                if !current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    segments.append(current)
                }
                current = ""
                i += 1
                continue
            }
            if ch == ")" {
                let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    segments.append(current)
                }
                current = ""
                i += 1
                continue
            }
            if ch == "<",
               i + 1 < chars.count,
               chars[i + 1] == "<",
               !(i + 2 < chars.count && chars[i + 2] == "<") {
                if let delimiter = parseHeredocDelimiter(chars: chars, startIndex: i + 2) {
                    pendingHeredocs.append(delimiter)
                }
                current.append(ch)
                i += 1
                continue
            }
            if ch == ";" {
                segments.append(current)
                current = ""
                i += 1
                continue
            }
            if ch == "\n" {
                segments.append(current)
                current = ""
                i += 1
                if !pendingHeredocs.isEmpty {
                    skippingHeredocBody = true
                }
                continue
            }
            if ch == "&" || ch == "|" {
                if i + 1 < chars.count && chars[i + 1] == ch {
                    segments.append(current)
                    current = ""
                    i += 2
                    continue
                }
                if ch == "|" {
                    segments.append(current)
                    current = ""
                    i += 1
                    continue
                }
            }
            current.append(ch)
            i += 1
        }
        if !current.isEmpty {
            segments.append(current)
        }
        return segments
    }

    private static func parseHeredocDelimiter(chars: [Character], startIndex: Int) -> String? {
        var j = startIndex
        if j < chars.count && chars[j] == "-" {
            j += 1
        }
        while j < chars.count && (chars[j] == " " || chars[j] == "\t") {
            j += 1
        }
        var delimiter = ""
        var quote: Character? = nil
        var escaped = false
        while j < chars.count {
            let ch = chars[j]
            if escaped {
                delimiter.append(ch)
                escaped = false
                j += 1
                continue
            }
            if ch == "\\", quote != "'" {
                escaped = true
                j += 1
                continue
            }
            if let q = quote {
                if ch == q {
                    quote = nil
                } else {
                    delimiter.append(ch)
                }
                j += 1
                continue
            }
            if ch == "'" || ch == "\"" {
                quote = ch
                j += 1
                continue
            }
            if ch.isWhitespace || ch == ";" || ch == "&" || ch == "|" || ch == "<" || ch == ">" || ch == "(" || ch == ")" {
                break
            }
            delimiter.append(ch)
            j += 1
        }
        return delimiter.isEmpty ? nil : delimiter
    }

    private static func tokenizeShellWords(_ segment: String) -> [String] {
        var tokens: [String] = []
        var current = ""
        var hasToken = false
        var quote: Character? = nil
        var escaped = false

        for ch in segment {
            if escaped {
                escaped = false
                if ch == "\n" {
                    // POSIX 续行符：\<newline> 整体消除，不生成 "\n" token
                    continue
                }
                current.append(ch)
                hasToken = true
                continue
            }
            if ch == "\\", quote != "'" {
                escaped = true
                continue
            }
            if let q = quote {
                if ch == q {
                    quote = nil
                } else {
                    current.append(ch)
                }
                hasToken = true
                continue
            }
            if ch == "'" || ch == "\"" {
                quote = ch
                hasToken = true
                continue
            }
            if ch.isWhitespace {
                if hasToken {
                    tokens.append(current)
                    current = ""
                    hasToken = false
                }
                continue
            }
            current.append(ch)
            hasToken = true
        }
        if hasToken {
            tokens.append(current)
        }
        return tokens
    }

    private static func parseGitCommand(
        tokens: [String],
        baseDir: String
    ) -> (subcommand: String, explicitDirectory: String?, subcommandArgs: [String])? {
        var idx = 0
        while idx < tokens.count {
            let tok = tokens[idx]
            if tok == "env" || tok == "rtk" {
                idx += 1
                continue
            }
            if tok.contains("="), !tok.hasPrefix("-"), !tok.hasPrefix("/") {
                idx += 1
                continue
            }
            break
        }
        guard idx < tokens.count else { return nil }
        let cmd = tokens[idx]
        guard cmd == "git" || cmd.hasSuffix("/git") else { return nil }
        idx += 1

        var explicitDirectory: String? = nil
        let optionsWithValue: Set<String> = [
            "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix",
        ]

        while idx < tokens.count {
            let tok = tokens[idx]
            if tok == "-C" {
                if idx + 1 < tokens.count {
                    explicitDirectory = resolvePath(tokens[idx + 1], base: baseDir)
                    idx += 2
                    continue
                }
                break
            }
            if tok.hasPrefix("-C"), tok.count > 2 {
                explicitDirectory = resolvePath(String(tok.dropFirst(2)), base: baseDir)
                idx += 1
                continue
            }
            if optionsWithValue.contains(tok) {
                idx += 2
                continue
            }
            if tok.hasPrefix("-") {
                idx += 1
                continue
            }
            return (tok.lowercased(), explicitDirectory, Array(tokens[(idx + 1)...]))
        }
        return nil
    }

    private static func skipShellRedirection(args: [String], index: Int) -> Int? {
        let tok = args[index]
        let standaloneOperators: Set<String> = [
            ">", ">>", "<", "<<", "<<-", "<<<", ">&", "<&", "&>", "&>>",
            "0<", "1>", "1>>", "2>", "2>>",
        ]
        if standaloneOperators.contains(tok) {
            return min(args.count, index + 2)
        }
        let inlinePrefixes = [
            "<<-", "<<<", "<<", "&>>", "&>", ">>", ">&", "<&",
            "0<", "1>>", "1>", "2>>", "2>", ">", "<",
        ]
        for prefix in inlinePrefixes {
            if tok.hasPrefix(prefix), tok.count > prefix.count {
                return index + 1
            }
        }
        return nil
    }

    private static func parseGitAddArgs(
        _ args: [String],
        baseDir: String,
        stagesAll: inout Bool,
        stagesTrackedOnly: inout Bool,
        explicitPaths: inout [String]
    ) {
        let valueFlags: Set<String> = ["--pathspec-from-file", "--chmod"]
        var afterDoubleDash = false
        var i = 0
        while i < args.count {
            let tok = args[i]
            if let nextIdx = skipShellRedirection(args: args, index: i) {
                i = nextIdx
                continue
            }
            if !afterDoubleDash && tok == "--" {
                afterDoubleDash = true
                i += 1
                continue
            }
            if !afterDoubleDash && tok.hasPrefix("-") {
                if tok == "-A" || tok == "--all" {
                    stagesAll = true
                    i += 1
                    continue
                }
                if tok == "-u" || tok == "--update" {
                    stagesTrackedOnly = true
                    i += 1
                    continue
                }
                if valueFlags.contains(tok) {
                    i += 2
                    continue
                }
                if tok.hasPrefix("--") {
                    i += 1
                    continue
                }
                for ch in tok.dropFirst() {
                    if ch == "A" {
                        stagesAll = true
                    } else if ch == "u" {
                        stagesTrackedOnly = true
                    }
                }
                i += 1
                continue
            }

            if tok == "." || tok == "./" || tok == ":/" {
                stagesAll = true
            } else {
                let resolved = resolvePath(tok, base: baseDir)
                if !resolved.isEmpty {
                    explicitPaths.append(resolved)
                }
            }
            i += 1
        }
    }

    private static func parseGitCommitArgs(
        _ args: [String],
        baseDir: String,
        stagesTrackedOnly: inout Bool,
        explicitPaths: inout [String]
    ) {
        let valueFlags: Set<String> = [
            "-m", "-F", "-C", "-c", "-t",
            "--message", "--file", "--author", "--date",
            "--fixup", "--squash", "--cleanup", "--trailer",
            "--pathspec-from-file", "--reuse-message", "--reedit-message",
            "--template", "--untracked-files",
        ]
        let clusterValueChars: Set<Character> = ["m", "F", "C", "c", "t"]
        var afterDoubleDash = false
        var i = 0
        while i < args.count {
            let tok = args[i]
            if let nextIdx = skipShellRedirection(args: args, index: i) {
                i = nextIdx
                continue
            }
            if !afterDoubleDash && tok == "--" {
                afterDoubleDash = true
                i += 1
                continue
            }
            if !afterDoubleDash && tok.hasPrefix("-") {
                if tok == "-a" || tok == "--all" {
                    stagesTrackedOnly = true
                    i += 1
                    continue
                }
                if tok == "-u" {
                    if i + 1 < args.count, ["no", "normal", "all"].contains(args[i + 1]) {
                        i += 2
                    } else {
                        i += 1
                    }
                    continue
                }
                if valueFlags.contains(tok) {
                    i += 2
                    continue
                }
                if tok.hasPrefix("--") {
                    i += 1
                    continue
                }
                let scalars = Array(tok.dropFirst())
                var consumedNextToken = false
                for (offset, ch) in scalars.enumerated() {
                    if ch == "a" {
                        stagesTrackedOnly = true
                    } else if clusterValueChars.contains(ch) {
                        if offset == scalars.count - 1 {
                            consumedNextToken = true
                        }
                        break
                    }
                }
                i += consumedNextToken ? 2 : 1
                continue
            }

            if tok == "." || tok == "./" || tok == ":/" {
                stagesTrackedOnly = true
            } else {
                let resolved = resolvePath(tok, base: baseDir)
                if !resolved.isEmpty {
                    explicitPaths.append(resolved)
                }
            }
            i += 1
        }
    }

    private static func parsePorcelainEntries(
        _ stdout: String
    ) -> [PorcelainEntry] {
        let lines = stdout.split(separator: "\n", omittingEmptySubsequences: true)
        var result: [PorcelainEntry] = []

        for rawLine in lines {
            let cleanLine = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : String(rawLine)
            guard cleanLine.count >= 4 else { continue }
            let xIdx = cleanLine.startIndex
            let yIdx = cleanLine.index(after: xIdx)
            let sepIdx = cleanLine.index(after: yIdx)
            guard cleanLine[sepIdx] == " " || cleanLine[sepIdx] == "\t" else { continue }
            let x = cleanLine[xIdx]
            let y = cleanLine[yIdx]
            let pathStart = cleanLine.index(after: sepIdx)
            var rawPath = String(cleanLine[pathStart...]).trimmingCharacters(in: .whitespaces)
            if let arrowRange = rawPath.range(of: " -> ", options: .backwards) {
                rawPath = String(rawPath[arrowRange.upperBound...])
            }
            guard !rawPath.isEmpty, !rawPath.hasSuffix("/") else { continue }

            let statusCode: String
            if x == "?" && y == "?" {
                statusCode = "??"
            } else if x == "A" || y == "A" {
                statusCode = "A"
            } else if x == "D" || y == "D" {
                statusCode = "D"
            } else {
                statusCode = "M"
            }
            result.append(
                PorcelainEntry(
                    indexStatus: x,
                    workTreeStatus: y,
                    statusCode: statusCode,
                    relativePath: rawPath
                )
            )
        }
        return result
    }

    private static func loadTrackedFileDiff(
        repoRoot: String,
        relativePath: String,
        cachedOnly: Bool = false
    ) async -> String {
        if cachedOnly {
            let cachedDiff = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["diff", "--no-color", "-U3", "--cached", "--", relativePath]
            )
            if cachedDiff.exitCode == 0 {
                return cachedDiff.stdout
            }
        }
        let headDiff = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["diff", "--no-color", "-U3", "HEAD", "--", relativePath]
        )
        if headDiff.exitCode == 0 {
            return headDiff.stdout
        }
        let cachedDiff = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["diff", "--no-color", "-U3", "--cached", "--", relativePath]
        )
        if cachedDiff.exitCode == 0,
           !cachedDiff.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return cachedDiff.stdout
        }
        let workingDiff = await FileDiffReader.runGit(
            cwd: repoRoot,
            arguments: ["diff", "--no-color", "-U3", "--", relativePath]
        )
        return workingDiff.exitCode == 0 ? workingDiff.stdout : ""
    }

    fileprivate static func splitMultiFileUnifiedDiff(
        _ rawDiff: String
    ) -> [(relativePath: String, statusCode: String, rawSection: String)] {
        let normalized = rawDiff.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var sections: [[String]] = []
        var current: [String] = []

        for line in lines {
            if line.hasPrefix("diff --git ") {
                if !current.isEmpty {
                    sections.append(current)
                }
                current = [line]
            } else if !current.isEmpty {
                current.append(line)
            }
        }
        if !current.isEmpty {
            sections.append(current)
        }

        return sections.compactMap { sectionLines in
            guard let header = sectionLines.first else { return nil }
            var statusCode = "M"
            var plusPath: String? = nil
            var minusPath: String? = nil
            var renameToPath: String? = nil

            for line in sectionLines {
                if line.hasPrefix("@@") { break }
                if line.hasPrefix("new file mode ") {
                    statusCode = "A"
                } else if line.hasPrefix("deleted file mode ") {
                    statusCode = "D"
                } else if line.hasPrefix("+++ ") {
                    let raw = String(line.dropFirst(4))
                    if raw != "/dev/null" {
                        plusPath = extractGitDiffPath(raw, expectedPrefix: "b/")
                    }
                } else if line.hasPrefix("--- ") {
                    let raw = String(line.dropFirst(4))
                    if raw != "/dev/null" {
                        minusPath = extractGitDiffPath(raw, expectedPrefix: "a/")
                    }
                } else if line.hasPrefix("rename to ") {
                    renameToPath = extractGitDiffPath(String(line.dropFirst(10)), expectedPrefix: nil)
                }
            }

            let resolvedPath: String?
            if statusCode == "D" {
                resolvedPath = minusPath ?? plusPath ?? fallbackPathFromDiffHeader(header)
            } else {
                resolvedPath = plusPath ?? renameToPath ?? minusPath ?? fallbackPathFromDiffHeader(header)
            }
            guard let relativePath = resolvedPath, !relativePath.isEmpty else {
                return nil
            }
            return (relativePath, statusCode, sectionLines.joined(separator: "\n"))
        }
    }

    private static func extractGitDiffPath(_ rawToken: String, expectedPrefix: String?) -> String? {
        let trimmed = rawToken.trimmingCharacters(in: .newlines)
        let unquoted: String
        if trimmed.hasPrefix("\""), trimmed.hasSuffix("\""), trimmed.count >= 2 {
            unquoted = unescapeGitQuotedPath(String(trimmed.dropFirst().dropLast()))
        } else {
            unquoted = trimmed
        }
        if let expectedPrefix {
            guard unquoted.hasPrefix(expectedPrefix) else { return nil }
            let stripped = String(unquoted.dropFirst(expectedPrefix.count))
            return stripped.isEmpty ? nil : stripped
        }
        return unquoted.isEmpty ? nil : unquoted
    }

    private static func unescapeGitQuotedPath(_ body: String) -> String {
        var bytes: [UInt8] = []
        var idx = body.startIndex
        while idx < body.endIndex {
            let ch = body[idx]
            if ch == "\\" {
                let nextIdx = body.index(after: idx)
                guard nextIdx < body.endIndex else {
                    bytes.append(UInt8(ascii: "\\"))
                    break
                }
                let esc = body[nextIdx]
                switch esc {
                case "n":
                    bytes.append(UInt8(ascii: "\n"))
                    idx = body.index(after: nextIdx)
                case "r":
                    bytes.append(UInt8(ascii: "\r"))
                    idx = body.index(after: nextIdx)
                case "t":
                    bytes.append(UInt8(ascii: "\t"))
                    idx = body.index(after: nextIdx)
                case "\"":
                    bytes.append(UInt8(ascii: "\""))
                    idx = body.index(after: nextIdx)
                case "\\":
                    bytes.append(UInt8(ascii: "\\"))
                    idx = body.index(after: nextIdx)
                case "0"..."7":
                    var octVal = 0
                    var count = 0
                    var cur = nextIdx
                    while cur < body.endIndex, count < 3, let d = body[cur].asciiValue, d >= 48, d <= 55 {
                        octVal = octVal * 8 + Int(d - 48)
                        cur = body.index(after: cur)
                        count += 1
                    }
                    bytes.append(UInt8(truncatingIfNeeded: octVal))
                    idx = cur
                default:
                    bytes.append(contentsOf: String(esc).utf8)
                    idx = body.index(after: nextIdx)
                }
            } else {
                bytes.append(contentsOf: String(ch).utf8)
                idx = body.index(after: idx)
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private static func fallbackPathFromDiffHeader(_ header: String) -> String? {
        guard header.hasPrefix("diff --git ") else { return nil }
        let rest = String(header.dropFirst("diff --git ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        if rest.hasSuffix("\"") {
            let chars = Array(rest)
            var i = chars.count - 2
            while i >= 0 {
                if chars[i] == "\"" {
                    var slashCount = 0
                    var j = i - 1
                    while j >= 0 && chars[j] == "\\" {
                        slashCount += 1
                        j -= 1
                    }
                    if slashCount.isMultiple(of: 2), i == 0 || chars[i - 1] == " " {
                        let token = String(chars[i..<chars.count])
                        return extractGitDiffPath(token, expectedPrefix: "b/")
                    }
                }
                i -= 1
            }
        }
        if rest.hasPrefix("a/"), rest.count >= 5 {
            let chars = Array(rest)
            if chars.count.isMultiple(of: 2) == false {
                let mid = chars.count / 2
                if chars[mid] == " " && chars[mid + 1] == "b" && chars[mid + 2] == "/" {
                    let left = String(chars[2..<mid])
                    let right = String(chars[(mid + 3)..<chars.count])
                    if left == right && !right.isEmpty {
                        return right
                    }
                }
            }
        }
        guard let bRange = rest.range(of: " b/", options: .backwards) else { return nil }
        let path = String(rest[bRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        return path.isEmpty ? nil : path
    }

    private static func nonEmptyTrimmed(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

// MARK: - CompletionPeekFormatter

public enum CompletionPeekFormatter {
    public static func formatSubtitle(wave: WorkWave) -> String {
        // 最高优先级：卡住 / 异常中断 / 红色告警绝不可伪装成「已完成」
        let isStalledWave = wave.activeGuardrail?.code == "stalled"
            || wave.workers.contains(where: { $0.liveState == .stalled })
        if isStalledWave {
            let reason = firstNonEmpty(
                wave.activeGuardrail?.reason,
                wave.activeAlertBanner,
                wave.steeringGuidance?.headline
            )
            return reason.map { "卡住 · \($0)" } ?? "命令卡住 · 需切回窗口介入"
        }

        let isAbortedWave = wave.workers.contains(where: { $0.liveState == .aborted })
        if isAbortedWave {
            let reason = firstNonEmpty(
                wave.activeGuardrail?.reason,
                wave.activeAlertBanner,
                wave.steeringGuidance?.headline
            )
            return reason.map { "已中断 · \($0)" } ?? "任务异常中断"
        }

        if let audit = wave.checklistAudit, audit.isGateViolated {
            if audit.droppedCount > 0 {
                return "还有 \(audit.unresolvedCount) 项计划未完成（\(audit.resolvedCount)/\(audit.highWaterTotal) · 含 \(audit.droppedCount) 项已删去）"
            }
            return "还有 \(audit.unresolvedCount) 项计划未完成（\(audit.resolvedCount)/\(audit.highWaterTotal)）"
        }

        let isRedAlertWave = wave.health == .alert
            || wave.activeGuardrail?.severity.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "red"
        if isRedAlertWave && wave.deliveryReceipt == nil {
            let reason = firstNonEmpty(
                wave.activeGuardrail?.reason,
                wave.activeAlertBanner,
                wave.steeringGuidance?.headline
            )
            return reason ?? "运行告警 · 需介入"
        }

        let changes = wave.codeChanges ?? []
        let fileCount: Int
        let totalAdded: Int
        let totalRemoved: Int

        if !changes.isEmpty {
            fileCount = changes.count
            totalAdded = changes.reduce(0) { $0 + max(0, $1.addedLines) }
            totalRemoved = changes.reduce(0) { $0 + max(0, $1.removedLines) }
        } else if let mutated = wave.deliveryReceipt?.mutatedSourceFiles, mutated > 0 {
            fileCount = mutated
            totalAdded = 0
            totalRemoved = 0
        } else if wave.deliveryReceipt == nil && wave.effectiveTouchedFileCount > 0 {
            fileCount = wave.effectiveTouchedFileCount
            totalAdded = 0
            totalRemoved = 0
        } else {
            fileCount = 0
            totalAdded = 0
            totalRemoved = 0
        }

        let leftSegment: String?
        if fileCount > 0 {
            if totalAdded > 0 && totalRemoved > 0 {
                leftSegment = "改 \(fileCount) 文件 +\(totalAdded) -\(totalRemoved)"
            } else if totalAdded > 0 {
                leftSegment = "改 \(fileCount) 文件 +\(totalAdded)"
            } else if totalRemoved > 0 {
                leftSegment = "改 \(fileCount) 文件 -\(totalRemoved)"
            } else {
                leftSegment = "改 \(fileCount) 文件"
            }
        } else {
            leftSegment = nil
        }

        let rightSegment: String
        if let receipt = wave.deliveryReceipt {
            if receipt.isFailingExit {
                rightSegment = "末次校验失败"
            } else if receipt.isUnverifiedMutation || receipt.hasUncoveredStacks {
                rightSegment = "改动后未跑校验"
            } else if receipt.isVerifiedPass {
                if let passSummary = passedVerifySummary(from: wave) {
                    rightSegment = passSummary
                } else {
                    rightSegment = "校验通过"
                }
            } else {
                rightSegment = fallbackSingleLineSummary(
                    primary: receipt.summary,
                    secondary: wave.summary,
                    tertiary: wave.title
                )
            }
        } else if fileCount > 0 {
            switch wave.evidenceLevel {
            case .verifiedPass:
                rightSegment = passedVerifySummary(from: wave) ?? "校验通过"
            case .failingLoop:
                rightSegment = "末次校验失败"
            case .unverifiedMutation:
                rightSegment = "改动后未跑校验"
            case .runtimeProbed, .staticOnly:
                rightSegment = fallbackSingleLineSummary(
                    primary: wave.summary,
                    secondary: wave.title,
                    tertiary: "已完成"
                )
            }
        } else {
            rightSegment = fallbackSingleLineSummary(
                primary: wave.summary,
                secondary: wave.title,
                tertiary: "已完成"
            )
        }

        if let leftSegment, !rightSegment.isEmpty {
            return "\(leftSegment) · \(rightSegment)"
        }
        return leftSegment ?? rightSegment
    }

    private static func firstNonEmpty(_ candidates: String?...) -> String? {
        for raw in candidates {
            if let raw {
                let trimmed = raw
                    .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    return trimmed
                }
            }
        }
        return nil
    }

    private static func passedVerifySummary(from wave: WorkWave) -> String? {
        guard let step = wave.timeline?.last(where: {
            $0.kind == "verify" && ($0.status == "ok" || $0.status == "pass")
        }) else {
            return nil
        }
        let cleaned = sanitizeSingleLine(step.label, maxLength: 36)
        guard !cleaned.isEmpty else { return nil }
        if cleaned.contains("通过") || cleaned.contains("✓") {
            return cleaned
        }
        return "\(cleaned) 通过"
    }

    private static func fallbackSingleLineSummary(
        primary: String?,
        secondary: String?,
        tertiary: String
    ) -> String {
        for candidate in [primary, secondary, tertiary] {
            if let candidate {
                let cleaned = sanitizeSingleLine(candidate, maxLength: 48)
                if !cleaned.isEmpty {
                    return cleaned
                }
            }
        }
        return "已完成"
    }

    private static func sanitizeSingleLine(_ text: String, maxLength: Int) -> String {
        let collapsed = text
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard collapsed.count > maxLength, maxLength > 1 else {
            return collapsed
        }
        return String(collapsed.prefix(maxLength - 1)) + "…"
    }
}

// MARK: - SessionHygieneRolloverCopy (纯展示映射，零阈值)

/// 会话体检提醒的轻重分级（纯展示映射自 TS `SessionHygieneDecision`）。
public enum SessionHygieneGuidanceTier: String, Equatable, Sendable {
    case compactRecoverable
    case rolloverRecommended
    case urgentRollover
}

/// 换窗/减负提醒文案纯映射辅助：直接读取 `SessionHygieneReport.decision`，
/// 若旧版 daemon 未下发 `decision`，全部委托给隔离适配器 `LegacyHygieneAdapter`。
public struct SessionHygieneRolloverCopy: Equatable, Sendable {
    public let tier: SessionHygieneGuidanceTier
    public let recommendedAction: HygieneRecommendedAction
    public let severity: HygieneDecisionSeverity
    public let badgeTitle: String
    public let cardTitle: String
    public let peekTitle: String
    public let metricsLine: String
    public let compactMetrics: String
    public let compactBadgeTitle: String
    public let compactHeadline: String
    public let inlineContextSummary: String?
    public let primaryActionTitle: String
    public let compactActionTitle: String
    public let secondaryHandoffTitle: String?
    public let evidenceLines: [SessionHygieneEvidenceLine]
    public let surfaces: SessionHygieneSurfaceFlags
    public let copiedToast: String
    public let handoffCopiedToast: String

    public var isCompactRecoverable: Bool {
        recommendedAction == .compact || tier == .compactRecoverable
    }

    public static func resolvedDecision(
        for hygiene: SessionHygieneReport,
        isRunning: Bool = false,
        isHeadlessOrchestrated: Bool = false,
        coldCacheAlertEnabled: Bool = true
    ) -> SessionHygieneDecision {
        if let decision = hygiene.decision {
            return decision
        }
        return LegacyHygieneAdapter.synthesizeDecision(
            for: hygiene,
            isRunning: isRunning,
            isHeadlessOrchestrated: isHeadlessOrchestrated,
            coldCacheAlertEnabled: coldCacheAlertEnabled
        )
    }

    public static func resolve(
        for hygiene: SessionHygieneReport,
        isRunning: Bool = false,
        isHeadlessOrchestrated: Bool = false,
        coldCacheAlertEnabled: Bool = true
    ) -> SessionHygieneRolloverCopy {
        let decision = resolvedDecision(
            for: hygiene,
            isRunning: isRunning,
            isHeadlessOrchestrated: isHeadlessOrchestrated,
            coldCacheAlertEnabled: coldCacheAlertEnabled
        )

        let tier: SessionHygieneGuidanceTier = {
            if let guidanceTier = decision.guidanceTier {
                switch guidanceTier {
                case .compactRecoverable: return .compactRecoverable
                case .rolloverRecommended: return .rolloverRecommended
                case .urgentRollover: return .urgentRollover
                case .unknown: break
                }
            }
            switch decision.severity {
            case .urgent:
                return .urgentRollover
            case .none, .passive, .gentle, .advisory, .unknown:
                return decision.recommendedAction == .compact ? .compactRecoverable : .rolloverRecommended
            }
        }()

        let badgeTitle = nonEmpty(decision.copy.badgeTitle) ?? {
            switch tier {
            case .compactRecoverable: return "可先 /compact"
            case .urgentRollover: return "立即开新窗"
            case .rolloverRecommended: return "建议开新窗"
            }
        }()

        let cardTitle = nonEmpty(decision.copy.cardTitle)
            ?? nonEmpty(hygiene.headline)
            ?? (tier == .compactRecoverable ? "可先 /compact 释放空间" : "建议切换新会话")

        let peekTitle = nonEmpty(decision.copy.compactTitle)
            ?? cardTitle

        let metricsLine = nonEmpty(decision.copy.explanation)
            ?? nonEmpty(hygiene.summary)
            ?? cardTitle

        let primaryActionTitle = nonEmpty(decision.copy.primaryActionTitle)
            ?? (decision.recommendedAction == .compact ? "复制 /compact" : "复制交接包")

        let secondaryTitle = nonEmpty(decision.copy.secondaryActionTitle)
        let compactBadgeTitle = resolveCompactBadgeTitle(from: badgeTitle)
        let compactHeadline = resolveCompactHeadline(
            cardTitle: cardTitle,
            compactBadgeTitle: compactBadgeTitle
        )
        let inlineContextSummary = resolveInlineContextSummary(for: hygiene, decision: decision)
        let handoffToast = "交接摘要已复制 ✓ 请直接新建对话窗口粘贴继续"
        let compactToast = "已复制 /compact ✓ 贴入当前对话即可压缩释放空间"

        return SessionHygieneRolloverCopy(
            tier: tier,
            recommendedAction: decision.recommendedAction,
            severity: decision.severity,
            badgeTitle: badgeTitle,
            cardTitle: cardTitle,
            peekTitle: peekTitle,
            metricsLine: metricsLine,
            compactMetrics: metricsLine,
            compactBadgeTitle: compactBadgeTitle,
            compactHeadline: compactHeadline,
            inlineContextSummary: inlineContextSummary,
            primaryActionTitle: primaryActionTitle,
            compactActionTitle: primaryActionTitle,
            secondaryHandoffTitle: secondaryTitle,
            evidenceLines: decision.copy.evidenceLines,
            surfaces: decision.surfaces,
            copiedToast: decision.recommendedAction == .compact ? compactToast : handoffToast,
            handoffCopiedToast: handoffToast
        )
    }

    private static func resolveCompactBadgeTitle(from badgeTitle: String) -> String {
        if let separatorRange = badgeTitle.range(of: " · ") {
            let left = badgeTitle[..<separatorRange.lowerBound]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !left.isEmpty {
                return left
            }
        }
        if badgeTitle == "可 /compact 减负" {
            return "可 /compact"
        }
        return badgeTitle
    }

    private static func resolveCompactHeadline(
        cardTitle: String,
        compactBadgeTitle: String
    ) -> String {
        var headline = cardTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = compactBadgeTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !prefix.isEmpty, headline.hasPrefix(prefix) {
            let remainder = stripLeadingSeparators(headline.dropFirst(prefix.count))
            if !remainder.isEmpty {
                headline = remainder
            }
        }
        if prefix.contains("/compact"), headline.contains("/compact") {
            let stripped = headline
                .replacingOccurrences(of: " /compact ", with: "")
                .replacingOccurrences(of: " /compact", with: "")
                .replacingOccurrences(of: "/compact ", with: "")
                .replacingOccurrences(of: "/compact", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !stripped.isEmpty {
                headline = stripped
            }
        }
        return headline
    }

    private static func stripLeadingSeparators(_ substring: Substring) -> String {
        let separators: Set<Character> = ["，", ",", "：", ":", "·", " ", "-", "—", "\t"]
        var index = substring.startIndex
        while index < substring.endIndex, separators.contains(substring[index]) {
            index = substring.index(after: index)
        }
        return String(substring[index...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func resolveInlineContextSummary(
        for hygiene: SessionHygieneReport,
        decision: SessionHygieneDecision
    ) -> String? {
        var parts: [String] = []
        let windowTokens = decision.effectiveWindowTokens ?? hygiene.contextWindowTokens
        if let latest = hygiene.latestContextTokens,
           latest > 0,
           let window = windowTokens,
           window > 0 {
            let latestStr = WaveTelemetryFormatter.compactWindowTokenCount(latest)
            let windowStr = WaveTelemetryFormatter.compactWindowTokenCount(window)
            let ratio: Double = {
                if let explicit = hygiene.contextFillRatio, explicit.isFinite {
                    return explicit
                }
                return Double(latest) / Double(window)
            }()
            let pct = Int((min(9.99, max(0, ratio)) * 100).rounded())
            parts.append("\(latestStr)/\(windowStr) (\(pct)%)")
        } else if let ratio = hygiene.contextFillRatio, ratio.isFinite, ratio > 0 {
            let pct = Int((min(9.99, max(0, ratio)) * 100).rounded())
            parts.append("上下文 \(pct)%")
        }

        switch decision.primaryReasonCode {
        case .idleCacheCold:
            if let mins = hygiene.idleMinutes, mins > 0 {
                parts.append("闲置 \(mins)m")
            }
        case .compactionFloorHigh:
            if let floor = hygiene.postCompactionFloorRatio, floor.isFinite, floor > 0 {
                parts.append("底噪 \(Int((floor * 100).rounded()))%")
            }
        case .multimodalBloat:
            if let imgs = hygiene.activeWindowImageCount, imgs > 0 {
                parts.append("\(imgs) 图")
            }
        case .cacheThrashing:
            if let rho = hygiene.prefixRetentionRatio, rho.isFinite {
                parts.append("留存 \(Int((min(1, max(0, rho)) * 100).rounded()))%")
            }
        default:
            break
        }

        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

// MARK: - WaveTelemetryFormatter

public enum WaveTelemetryFormatter {
    private static let posixLocale = Locale(identifier: "en_US_POSIX")

    public static func compactTokenLabel(_ totalTokens: Int) -> String {
        let clamped = max(0, totalTokens)
        if clamped < 1_000 {
            return "\(clamped) tok"
        }
        if clamped < 1_000_000 {
            return String(format: "%.1fK tok", locale: posixLocale, Double(clamped) / 1_000.0)
        }
        if clamped < 1_000_000_000 {
            return String(format: "%.1fM tok", locale: posixLocale, Double(clamped) / 1_000_000.0)
        }
        return String(format: "%.1fB tok", locale: posixLocale, Double(clamped) / 1_000_000_000.0)
    }

    /// 紧凑无小数数字标签（供安静数字油表 `380K/512K (74%)` 使用）。
    public static func compactWindowTokenCount(_ totalTokens: Int) -> String {
        let clamped = max(0, totalTokens)
        if clamped >= 1_000_000_000 {
            if clamped % 1_000_000_000 == 0 {
                return "\(clamped / 1_000_000_000)B"
            }
            return String(format: "%.1fB", locale: posixLocale, Double(clamped) / 1_000_000_000.0)
        }
        if clamped >= 1_000_000 {
            if clamped % 1_000_000 == 0 {
                return "\(clamped / 1_000_000)M"
            }
            return String(format: "%.1fM", locale: posixLocale, Double(clamped) / 1_000_000.0)
        }
        if clamped >= 1_000 {
            return "\(Int(round(Double(clamped) / 1_000.0)))K"
        }
        return "\(clamped)"
    }

    /// 安静中性色数字油表：`380K/512K (74%)`（零警报色调）。
    public static func compactContextGauge(
        usedTokens: Int,
        windowTokens: Int,
        ratio: Double? = nil
    ) -> String? {
        guard usedTokens > 0, windowTokens > 0 else { return nil }
        let resolvedRatio: Double = {
            if let ratio, ratio.isFinite {
                return max(0, min(1, ratio))
            }
            return max(0, min(1, Double(usedTokens) / Double(windowTokens)))
        }()
        let pct = Int(round(resolvedRatio * 100.0))
        return "\(compactWindowTokenCount(usedTokens))/\(compactWindowTokenCount(windowTokens)) (\(pct)%)"
    }

    public static func compactCostLabel(_ usd: Double?) -> String? {
        guard let usd, usd.isFinite, usd >= 0.05 else { return nil }
        return "~$" + String(format: "%.1f", locale: posixLocale, usd)
    }

    public static func compactSummary(_ telemetry: WaveLiveTelemetry, includeCost: Bool = true) -> String? {
        guard telemetry.totalTokens > 0 else { return nil }
        var parts = [compactTokenLabel(telemetry.totalTokens)]
        if includeCost, let cost = compactCostLabel(telemetry.estimatedCostUsd) {
            parts.append(cost)
        }
        if let ratio = telemetry.contextFillRatio, ratio.isFinite, ratio >= 0.65 {
            parts.append("CTX \(Int(round(ratio * 100)))%")
        }
        return parts.joined(separator: " · ")
    }

    public static func tooltipText(_ telemetry: WaveLiveTelemetry) -> String {
        tooltipText(telemetry: telemetry, hygiene: nil)
    }

    public static func tooltipText(
        telemetry: WaveLiveTelemetry?,
        hygiene: SessionHygieneReport?
    ) -> String {
        var lines: [String] = []
        if let telemetry {
            var ioLine = "输入 \(compactTokenLabel(telemetry.inputTokens)) / 输出 \(compactTokenLabel(telemetry.outputTokens))"
            if telemetry.llmCalls > 0 {
                ioLine += " · \(telemetry.llmCalls) 次调用"
            }
            lines.append(ioLine)

            if let model = telemetry.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
                lines.append("模型：\(model)")
            }

            if let latest = telemetry.latestContextTokens, latest > 0 {
                var ctxLine = "上下文占用：\(compactTokenLabel(latest))"
                if let window = telemetry.contextWindowTokens, window > 0 {
                    ctxLine += " / \(compactTokenLabel(window))"
                }
                if let ratio = telemetry.contextFillRatio, ratio.isFinite {
                    ctxLine += "（\(Int(round(ratio * 100)))%）"
                }
                lines.append(ctxLine)
            } else if let ratio = telemetry.contextFillRatio, ratio.isFinite, ratio > 0 {
                lines.append("上下文占用：\(Int(round(ratio * 100)))%")
            }

            if let cost = compactCostLabel(telemetry.estimatedCostUsd) {
                lines.append("估算费用：\(cost)")
            }
        } else if let hygiene,
                  let latest = hygiene.latestContextTokens,
                  latest > 0 {
            var ctxLine = "上下文占用：\(compactTokenLabel(latest))"
            if let window = hygiene.contextWindowTokens, window > 0 {
                ctxLine += " / \(compactTokenLabel(window))"
            }
            if let ratio = hygiene.contextFillRatio, ratio.isFinite {
                ctxLine += "（\(Int(round(ratio * 100)))%）"
            }
            lines.append(ctxLine)
        }

        if let hygiene {
            if let cacheHit = hygiene.recentCacheHitRatio, cacheHit.isFinite {
                let pct = Int(round(max(0, min(1, cacheHit)) * 100.0))
                lines.append("缓存命中率：\(pct)%")
            }
            if let images = hygiene.activeWindowImageCount, images > 0 {
                lines.append("活跃图片：\(images) 张")
            }
            if hygiene.compactionCount > 0 {
                if let floorRatio = hygiene.postCompactionFloorRatio, floorRatio.isFinite {
                    let floorPct = Int(round(max(0, min(1, floorRatio)) * 100.0))
                    if let floorTokens = hygiene.postCompactionFloorTokens, floorTokens > 0 {
                        lines.append("上次压缩底噪：\(compactWindowTokenCount(floorTokens))（\(floorPct)% · 已压缩 \(hygiene.compactionCount) 次）")
                    } else {
                        lines.append("上次压缩底噪：\(floorPct)%（已压缩 \(hygiene.compactionCount) 次）")
                    }
                } else {
                    lines.append("已压缩：\(hygiene.compactionCount) 次")
                }
            }
        }

        return lines.joined(separator: "\n")
    }
}

// MARK: - CrossAgentHandoffBuilder

public enum CrossAgentHandoffBuilder {
    private static let maxListedFiles = 12
    private static let maxChildSessions = 4

    public static func build(
        wave: WorkWave,
        workspace: WorkspaceSummary?,
        sessions: [LiveSessionSnapshot] = [],
        probeDisk: Bool = true,
        homeDirectory: String = NSHomeDirectory(),
        environment: [String: String] = ProcessInfo.processInfo.environment,
        fileManager: FileManager = .default
    ) -> String {
        buildBody(
            wave: wave,
            workspaceName: workspace?.projectName,
            workspaceCwd: workspace?.cwd,
            workspaceHeadline: workspace?.headline,
            sessions: sessions,
            probeDisk: probeDisk,
            homeDirectory: homeDirectory,
            environment: environment,
            fileManager: fileManager
        )
    }

    public static func buildCleanRolloverHandoff(
        wave: WorkWave,
        workspace: WorkspaceSummary?,
        hygiene: SessionHygieneReport? = nil,
        sessions: [LiveSessionSnapshot] = [],
        probeDisk: Bool = true,
        homeDirectory: String = NSHomeDirectory(),
        environment: [String: String] = ProcessInfo.processInfo.environment,
        fileManager: FileManager = .default
    ) -> String {
        let rawCwd = workspace?.cwd.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawProject = workspace?.projectName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let fallbackProject = rawCwd.split(separator: "/").last.map(String.init) ?? ""
        let projectName = !rawProject.isEmpty
            ? rawProject
            : (!fallbackProject.isEmpty ? fallbackProject : "当前项目")

        var lines: [String] = []
        if !rawCwd.isEmpty {
            lines.append("# 净身换窗交接包 · \(projectName) (`\(rawCwd)`)")
        } else {
            lines.append("# 净身换窗交接包 · \(projectName)")
        }

        var sessionLines: [String] = []
        appendSessionContextLines(
            into: &sessionLines,
            wave: wave,
            workspaceCwd: workspace?.cwd,
            hygiene: hygiene,
            sessions: sessions,
            probeDisk: probeDisk,
            homeDirectory: homeDirectory,
            environment: environment,
            fileManager: fileManager
        )
        if !sessionLines.isEmpty {
            lines.append("")
            lines.append("## 来源会话与路径")
            lines.append(contentsOf: sessionLines)
        }

        // Section 1: 换窗原因（已体检）
        let telemetrySummary: String? = {
            guard let telemetry = wave.liveTelemetry else { return nil }
            var parts: [String] = []
            if let summary = WaveTelemetryFormatter.compactSummary(telemetry) {
                parts.append(summary)
            }
            if let latest = telemetry.latestContextTokens,
               let window = telemetry.contextWindowTokens,
               let gauge = WaveTelemetryFormatter.compactContextGauge(
                   usedTokens: latest,
                   windowTokens: window,
                   ratio: telemetry.contextFillRatio
               ) {
                parts.append("上下文水位 \(gauge)")
            }
            if let model = nonEmptyTrimmed(telemetry.model) {
                parts.append("模型 `\(model)`")
            }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        }()
        let hygieneSummary = nonEmptyTrimmed(hygiene?.decision?.copy.explanation)
            ?? nonEmptyTrimmed(hygiene?.summary)
            ?? nonEmptyTrimmed(hygiene?.headline)
            ?? telemetrySummary
            ?? "长会话上下文或体积偏重，建议切换新会话保持高响应"
        lines.append("")
        lines.append("## 换窗原因（已体检）")
        lines.append("- \(singleLine(hygieneSummary))")

        // Section 2: 刚完成的已验证进展
        lines.append("")
        lines.append("## 刚完成的已验证进展")

        let promptGoal = nonEmptyTrimmed(wave.userPrompt)
            ?? nonEmptyTrimmed(wave.title)
            ?? "未记录任务目标"
        lines.append("- **本轮目标**：\(singleLine(promptGoal))")

        let receiptSummary = nonEmptyTrimmed(wave.deliveryReceipt?.summary)
            ?? nonEmptyTrimmed(wave.summary)
            ?? wave.evidenceLevel.badgeLabel
        lines.append("- **交付结论**：\(singleLine(receiptSummary))")

        let changes = wave.codeChanges ?? []
        if !changes.isEmpty {
            lines.append("- **核心改动文件（前 \(min(changes.count, 8)) 个）**：")
            for change in changes.prefix(8) {
                var entry = "  - `\(change.path)` (+\(change.addedLines)/-\(change.removedLines))"
                let symbols = change.symbols
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                if !symbols.isEmpty {
                    entry += " · 符号：\(symbols.prefix(4).joined(separator: ", "))"
                }
                lines.append(entry)
            }
            if changes.count > 8 {
                lines.append("  - … 其余 \(changes.count - 8) 个文件未展开")
            }
        } else if !wave.touchedFiles.isEmpty {
            lines.append("- **核心改动文件（前 \(min(wave.touchedFiles.count, 8)) 个）**：")
            for path in wave.touchedFiles.prefix(8) {
                lines.append("  - `\(path)`")
            }
            if wave.touchedFiles.count > 8 {
                lines.append("  - … 其余 \(wave.touchedFiles.count - 8) 个文件未展开")
            }
        } else {
            lines.append("- **核心改动文件**：无源码文件改动")
        }

        // Section 3: 下一步衔接建议
        lines.append("")
        lines.append("## 下一步衔接建议")
        let needsFollowUpVerification = wave.deliveryReceipt?.isFailingExit == true
            || wave.deliveryReceipt?.isUnverifiedMutation == true
            || wave.deliveryReceipt?.hasUncoveredStacks == true
            || wave.verifyFailCount > 0

        if needsFollowUpVerification,
           let followUp = nonEmptyTrimmed(wave.deliveryReceipt?.followUpPrompt) {
            lines.append("- \(singleLine(followUp))")
        } else if needsFollowUpVerification {
            lines.append("- \(defaultNextStep(for: wave))")
        } else {
            lines.append("- 请直接基于当前 Git 工作区现状继续后续开发，无需重复探索或重跑已完成的工作。")
        }

        return lines.joined(separator: "\n")
    }

    public static func buildWorktreeIsolationHandoff(
        projectName: String,
        sourceCwd: String,
        worktreePath: String,
        branch: String,
        goal: String?,
        conflictingFiles: [String]
    ) -> String {
        let trimmedProject = nonEmptyTrimmed(projectName)
            ?? nonEmptyTrimmed(sourceCwd.split(separator: "/").last.map(String.init))
            ?? "当前项目"
        let trimmedSourceCwd = sourceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedWorktreePath = worktreePath.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedBranch = branch.trimmingCharacters(in: .whitespacesAndNewlines)

        var lines: [String] = [
            "# Worktree 隔离工作区交接包 · \(trimmedProject)",
            "",
            "- **新隔离 Worktree 路径**：`\(trimmedWorktreePath)`",
            "- **独立工作分支**：`\(trimmedBranch)`",
            "- **原主仓路径（只读参考）**：`\(trimmedSourceCwd)`",
        ]

        if let trimmedGoal = nonEmptyTrimmed(goal) {
            lines.append("- **当前任务目标**：\(singleLine(trimmedGoal))")
        }

        let cleanedFiles = conflictingFiles
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !cleanedFiles.isEmpty {
            lines.append("- **涉及冲突文件（请在新 Worktree 内独立修改）**：")
            for file in cleanedFiles.prefix(maxListedFiles) {
                lines.append("  - `\(file)`")
            }
            if cleanedFiles.count > maxListedFiles {
                lines.append("  - … 其余 \(cleanedFiles.count - maxListedFiles) 个文件未展开")
            }
        }

        lines.append("")
        lines.append("## 执行硬约束")
        lines.append("- **严禁修改原主仓路径（`\(trimmedSourceCwd)`），所有文件改动与命令执行必须在上述新 Worktree 路径内进行**（工作目录：`\(trimmedWorktreePath)`，分支：`\(trimmedBranch)`）。")
        lines.append("- 请先切换到新 Worktree 目录并确认当前分支为 `\(trimmedBranch)`，再读取/编辑代码与运行校验。")
        lines.append("- 完成后无需手动 merge 回主仓，可在 Vigil 任务卡内一键拍安全快照并合回主分支。")

        return lines.joined(separator: "\n")
    }

    public static func buildPostRollbackCleanRestartHandoff(
        projectName: String,
        cwd: String,
        anchor: FlightAnchorEntry,
        restoredFiles: [String],
        removedNewFiles: [String],
        reason: String? = nil
    ) -> String {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallbackProject = trimmedCwd.split(separator: "/").last.map(String.init) ?? ""
        let resolvedProject = nonEmptyTrimmed(projectName)
            ?? nonEmptyTrimmed(fallbackProject)
            ?? "当前项目"

        let anchorTitle = nonEmptyTrimmed(anchor.label) ?? anchor.anchorKind.label
        let anchorTimeLabel = formatAnchorTimestamp(anchor.capturedAt)

        var lines: [String] = [
            "# 回退后干净重开交接包 · \(resolvedProject)",
            "",
            "- **项目名称**：\(resolvedProject)",
        ]
        if !trimmedCwd.isEmpty {
            lines.append("- **工作目录**：`\(trimmedCwd)`")
        }
        lines.append("- **已回退至健康锚点**：\(singleLine(anchorTitle))（\(anchor.anchorKind.label) · \(anchorTimeLabel)）")
        if let cleanReason = nonEmptyTrimmed(reason) {
            lines.append("- **回退原因**：\(singleLine(cleanReason))")
        }

        let cleanRestored = normalizedUniqueFilePaths(restoredFiles)
        let cleanRemoved = normalizedUniqueFilePaths(removedNewFiles)

        lines.append("")
        lines.append("## 工作区还原明细")
        if !cleanRestored.isEmpty {
            lines.append("- **已恢复修改/删除的文件（\(cleanRestored.count) 个）**：")
            for path in cleanRestored.prefix(maxListedFiles) {
                lines.append("  - `\(path)`")
            }
            if cleanRestored.count > maxListedFiles {
                lines.append("  - … 其余 \(cleanRestored.count - maxListedFiles) 个已恢复文件未展开")
            }
        } else {
            lines.append("- **已恢复修改/删除的文件**：无")
        }

        if !cleanRemoved.isEmpty {
            lines.append("- **已清理的新增文件（\(cleanRemoved.count) 个）**：")
            for path in cleanRemoved.prefix(maxListedFiles) {
                lines.append("  - `\(path)`")
            }
            if cleanRemoved.count > maxListedFiles {
                lines.append("  - … 其余 \(cleanRemoved.count - maxListedFiles) 个已清理文件未展开")
            }
        } else {
            lines.append("- **已清理的新增文件**：无")
        }

        lines.append("")
        lines.append("## 新窗口接力要求")
        lines.append("- 当前工作区已回到上述健康锚点对应的干净已验证基线，回退前的错误变更及衍生临时文件均已还原或清理。")
        lines.append("- 请直接基于当前工作目录的现有文件状态继续排查与实现，**不要沿用或重复已被回退的错误修改思路**。")
        lines.append("- 完成新改动后，请重新运行对应技术栈的编译与测试校验，确认全部通过后再交付。")

        return lines.joined(separator: "\n")
    }

    private static func formatAnchorTimestamp(_ rawTimestamp: Double) -> String {
        guard rawTimestamp.isFinite, rawTimestamp > 0 else {
            return "时间未知"
        }
        let seconds = rawTimestamp > 10_000_000_000 ? rawTimestamp / 1000.0 : rawTimestamp
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter.string(from: Date(timeIntervalSince1970: seconds))
    }

    private static func normalizedUniqueFilePaths(_ paths: [String]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for raw in paths {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }

    private static func buildBody(
        wave: WorkWave,
        workspaceName: String?,
        workspaceCwd: String?,
        workspaceHeadline: String?,
        sessions: [LiveSessionSnapshot],
        probeDisk: Bool,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> String {
        let rawCwd = workspaceCwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawProject = workspaceName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let fallbackProject = rawCwd.split(separator: "/").last.map(String.init) ?? ""
        let projectName = !rawProject.isEmpty
            ? rawProject
            : (!fallbackProject.isEmpty ? fallbackProject : "当前项目")

        var lines: [String] = []
        if !rawCwd.isEmpty {
            lines.append("## 任务交接：\(projectName) (`\(rawCwd)`)")
        } else {
            lines.append("## 任务交接：\(projectName)")
        }

        let goal = nonEmptyTrimmed(wave.title)
            ?? nonEmptyTrimmed(wave.userPrompt)
            ?? nonEmptyTrimmed(workspaceHeadline)
            ?? "未记录"
        lines.append("")
        appendSessionContextLines(
            into: &lines,
            wave: wave,
            workspaceCwd: workspaceCwd,
            hygiene: wave.sessionHygiene,
            sessions: sessions,
            probeDisk: probeDisk,
            homeDirectory: homeDirectory,
            environment: environment,
            fileManager: fileManager
        )
        lines.append("- **上一轮目标**：\(singleLine(goal))")

        // 改动文件清单（最多 12 个）
        let changes = wave.codeChanges ?? []
        if !changes.isEmpty {
            let totalAdded = changes.reduce(0) { $0 + max(0, $1.addedLines) }
            let totalRemoved = changes.reduce(0) { $0 + max(0, $1.removedLines) }
            lines.append("- **改动文件（\(changes.count) 个，+\(totalAdded) / -\(totalRemoved)）**：")
            for change in changes.prefix(maxListedFiles) {
                var entry = "  - `\(change.path)` (+\(change.addedLines)/-\(change.removedLines))"
                let symbols = change.symbols
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                if !symbols.isEmpty {
                    entry += " · 符号：\(symbols.prefix(4).joined(separator: ", "))"
                }
                lines.append(entry)
            }
            if changes.count > maxListedFiles {
                lines.append("  - … 其余 \(changes.count - maxListedFiles) 个文件未展开")
            }
        } else if !wave.touchedFiles.isEmpty {
            lines.append("- **改动文件（\(wave.touchedFiles.count) 个，+0 / -0）**：")
            for path in wave.touchedFiles.prefix(maxListedFiles) {
                lines.append("  - `\(path)`")
            }
            if wave.touchedFiles.count > maxListedFiles {
                lines.append("  - … 其余 \(wave.touchedFiles.count - maxListedFiles) 个文件未展开")
            }
        } else if let mutated = wave.deliveryReceipt?.mutatedSourceFiles, mutated > 0 {
            lines.append("- **改动文件（\(mutated) 个，+0 / -0）**：未提供逐文件明细")
        } else {
            lines.append("- **改动文件（0 个，+0 / -0）**：无源码改动")
        }

        // 当前验收状态
        let statusSummary = nonEmptyTrimmed(wave.deliveryReceipt?.summary)
            ?? nonEmptyTrimmed(wave.summary)
            ?? wave.evidenceLevel.badgeLabel
        var statusExtras: [String] = []

        let passedVerifyCommands = collectPassedVerifyCommands(from: wave)
        if !passedVerifyCommands.isEmpty {
            statusExtras.append("已通过命令：`\(passedVerifyCommands.joined(separator: "`, `"))`")
        }

        if let uncovered = wave.deliveryReceipt?.uncoveredStacks?.filter({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
           !uncovered.isEmpty {
            statusExtras.append("未校验栈：\(uncovered.joined(separator: ", "))")
        }

        if let stopAttr = wave.stopAttribution {
            let label = nonEmptyTrimmed(stopAttr.label)
            let reason = nonEmptyTrimmed(stopAttr.reason)
            if let label, let reason, label != reason {
                statusExtras.append("中断原因：\(label)（\(singleLine(reason))）")
            } else if let detail = label ?? reason {
                statusExtras.append("中断原因：\(singleLine(detail))")
            }
        }

        let violationCount = wave.policyViolations?.count ?? wave.deliveryReceipt?.policyViolationCount ?? 0
        if violationCount > 0 {
            statusExtras.append("规则违约：\(violationCount) 项")
        }

        if statusExtras.isEmpty {
            lines.append("- **当前验收状态**：\(singleLine(statusSummary))")
        } else {
            lines.append("- **当前验收状态**：\(singleLine(statusSummary))（\(statusExtras.joined(separator: "；"))）")
        }

        // 建议下一步
        let nextStep = nonEmptyTrimmed(wave.deliveryReceipt?.followUpPrompt)
            ?? nonEmptyTrimmed(wave.stopAttribution?.resumePrompt)
            ?? defaultNextStep(for: wave)
        lines.append("- **建议下一步**：\(singleLine(nextStep))")

        return lines.joined(separator: "\n")
    }

    private static func appendSessionContextLines(
        into lines: inout [String],
        wave: WorkWave,
        workspaceCwd: String?,
        hygiene: SessionHygieneReport?,
        sessions: [LiveSessionSnapshot],
        probeDisk: Bool,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) {
        let primarySessionId: String? = {
            if let hygiene {
                return nonEmptyTrimmed(hygiene.sessionId)
                    ?? nonEmptyTrimmed(wave.primarySessionId)
                    ?? nonEmptyTrimmed(wave.workers.first?.sessionId)
            }
            return nonEmptyTrimmed(wave.primarySessionId)
                ?? nonEmptyTrimmed(wave.sessionHygiene?.sessionId)
                ?? nonEmptyTrimmed(wave.workers.first?.sessionId)
        }()

        let matchedSession: LiveSessionSnapshot? = {
            if let primarySessionId,
               let direct = sessions.first(where: { $0.sessionId == primarySessionId }) {
                return direct
            }
            if let waveSid = nonEmptyTrimmed(wave.primarySessionId) {
                return sessions.first(where: { $0.sessionId == waveSid })
            }
            return nil
        }()

        let matchedWorker: WaveWorkerSummary? = {
            if let primarySessionId,
               let direct = wave.workers.first(where: { $0.sessionId == primarySessionId }) {
                return direct
            }
            return wave.workers.first(where: { $0.role == "orchestrator" })
        }()

        let primaryAgentType = nonEmptyTrimmed(matchedSession?.agentType)
            ?? nonEmptyTrimmed(wave.orchestratorAgentType)
            ?? nonEmptyTrimmed(matchedWorker?.agentType)
            ?? nonEmptyTrimmed(wave.agentTypes.first)

        let daemonSourcePath = nonEmptyTrimmed(wave.primarySourcePath)
            ?? nonEmptyTrimmed(matchedSession?.sourcePath)
            ?? nonEmptyTrimmed(matchedWorker?.sourcePath)

        let probeCwd = nonEmptyTrimmed(matchedSession?.cwd)
            ?? nonEmptyTrimmed(workspaceCwd)

        let fallbackInspectPath = nonEmptyTrimmed(hygiene?.inspectPath)
            ?? nonEmptyTrimmed(wave.sessionHygiene?.inspectPath)

        let resolved = AgentSessionLocator.resolve(
            agentType: primaryAgentType,
            sessionId: primarySessionId,
            cwd: probeCwd,
            daemonSourcePath: daemonSourcePath,
            fallbackInspectPath: fallbackInspectPath,
            probeDisk: probeDisk,
            homeDirectory: homeDirectory,
            environment: environment,
            fileManager: fileManager
        )

        if let resolved {
            if !resolved.displayName.isEmpty, let sid = resolved.sessionId {
                lines.append("- **来源会话**：\(resolved.displayName) · Session ID `\(sid)`")
            } else if let sid = resolved.sessionId {
                lines.append("- **来源会话**：Session ID `\(sid)`")
            } else if !resolved.displayName.isEmpty, resolved.sessionFilePath != nil {
                lines.append("- **来源会话**：\(resolved.displayName)")
            }

            if let sessionFilePath = resolved.sessionFilePath {
                lines.append("- **会话路径**：`\(sessionFilePath)`")
            } else if let rootHint = resolved.storageRootHint {
                lines.append("- **会话存放目录**：`\(rootHint)`（未自动定位到对应会话文件，可按 Session ID 检索）")
            }

            if let artifactDir = resolved.artifactDirectoryPath,
               artifactDir != resolved.sessionFilePath {
                lines.append("- **会话产物目录**：`\(artifactDir)`")
            }
        }

        let rawCwd = workspaceCwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let effectiveCwd = !rawCwd.isEmpty
            ? rawCwd
            : (nonEmptyTrimmed(matchedSession?.cwd) ?? "")
        if !effectiveCwd.isEmpty {
            if resolved?.sessionFilePath != nil {
                lines.append("- **原项目目录**：`\(effectiveCwd)`（若当前不在该目录，下文相对路径均以此目录为基准；如需完整历史可直接读取上述会话路径）")
            } else if resolved?.sessionId != nil, resolved?.storageRootHint != nil {
                lines.append("- **原项目目录**：`\(effectiveCwd)`（若当前不在该目录，下文相对路径均以此目录为基准；如需完整历史可按 Session ID 在存放目录检索）")
            } else {
                lines.append("- **原项目目录**：`\(effectiveCwd)`（若当前不在该目录，下文相对路径均以此目录为基准）")
            }
        }

        if wave.mode == .parallelWave {
            let excludedPrimaryId = resolved?.sessionId ?? AgentSessionLocator.normalizedSessionId(primarySessionId)
            var seenIds = Set<String>()
            var distinctWorkers: [(worker: WaveWorkerSummary, sid: String)] = []
            for worker in wave.workers {
                guard let sid = AgentSessionLocator.normalizedSessionId(worker.sessionId) else {
                    continue
                }
                if sid == excludedPrimaryId {
                    continue
                }
                if seenIds.insert(sid).inserted {
                    distinctWorkers.append((worker, sid))
                }
            }

            if !distinctWorkers.isEmpty {
                lines.append("- **关联子会话（\(distinctWorkers.count) 个）**：")
                for item in distinctWorkers.prefix(maxChildSessions) {
                    let worker = item.worker
                    let sid = item.sid
                    let matchingSession = sessions.first(where: { $0.sessionId == sid })
                    let childResolved = AgentSessionLocator.resolve(
                        agentType: nonEmptyTrimmed(matchingSession?.agentType) ?? nonEmptyTrimmed(worker.agentType),
                        sessionId: sid,
                        cwd: nonEmptyTrimmed(matchingSession?.cwd) ?? probeCwd,
                        daemonSourcePath: nonEmptyTrimmed(worker.sourcePath) ?? nonEmptyTrimmed(matchingSession?.sourcePath),
                        fallbackInspectPath: nil,
                        probeDisk: probeDisk,
                        homeDirectory: homeDirectory,
                        environment: environment,
                        fileManager: fileManager
                    )
                    let agentLabel: String = {
                        if let childResolved, !childResolved.displayName.isEmpty {
                            return childResolved.displayName
                        }
                        return AgentSessionLocator.displayName(for: worker.agentType)
                    }()
                    let roleTitle = nonEmptyTrimmed(worker.roleTitle)
                    let label: String
                    if let roleTitle, !agentLabel.isEmpty,
                       roleTitle.caseInsensitiveCompare(agentLabel) != .orderedSame {
                        label = "\(roleTitle)（\(agentLabel)）"
                    } else if let roleTitle {
                        label = roleTitle
                    } else if !agentLabel.isEmpty {
                        label = agentLabel
                    } else {
                        label = "子会话"
                    }

                    if let path = childResolved?.sessionFilePath {
                        lines.append("  - \(label) · `\(sid)` · `\(path)`")
                    } else {
                        lines.append("  - \(label) · `\(sid)`")
                    }
                }
                if distinctWorkers.count > maxChildSessions {
                    lines.append("  - … 其余 \(distinctWorkers.count - maxChildSessions) 个子会话未展开")
                }
            }
        }
    }

    private static func collectPassedVerifyCommands(from wave: WorkWave) -> [String] {
        guard let timeline = wave.timeline else { return [] }
        var seen = Set<String>()
        var commands: [String] = []
        for step in timeline where step.kind == "verify" && (step.status == "ok" || step.status == "pass") {
            let candidate = nonEmptyTrimmed(step.detail) ?? nonEmptyTrimmed(step.label)
            if let cmd = candidate, seen.insert(cmd).inserted {
                commands.append(cmd)
            }
        }
        return commands
    }

    private static func defaultNextStep(for wave: WorkWave) -> String {
        if wave.deliveryReceipt?.isFailingExit == true {
            return "请先定位并修复上述失败的校验命令，确保全部测试与编译通过后再交付。"
        }
        if wave.deliveryReceipt?.isUnverifiedMutation == true || wave.deliveryReceipt?.hasUncoveredStacks == true {
            return "请补充运行对应技术栈的编译与测试校验，确认改动回归通过。"
        }
        return "请基于以上改动与验收状态继续推进后续开发，并在改动完成后运行校验。"
    }

    private static func nonEmptyTrimmed(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func singleLine(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - SilentRiskFixPromptBuilder

public enum SilentRiskFixPromptBuilder {
    private static let maxListedFindings = 8

    public static func build(
        findings: [SilentRiskFinding],
        waveTitle: String? = nil
    ) -> String? {
        guard !findings.isEmpty else { return nil }

        let trimmedTitle = waveTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
        let titleSuffix = (trimmedTitle?.isEmpty == false) ? "（\(trimmedTitle!)）" : ""
        let substantive = findings.filter { !$0.isUnverifiedOnlyCode }

        if substantive.isEmpty {
            var seenPaths: Set<String> = []
            var unverifiedPaths: [String] = []
            for finding in findings {
                let path = finding.filePath.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !path.isEmpty, !seenPaths.contains(path) else { continue }
                seenPaths.insert(path)
                unverifiedPaths.append(path)
            }
            guard !unverifiedPaths.isEmpty else { return nil }

            var lines: [String] = ["以下改动文件尚无编译或测试验证背书\(titleSuffix)，请补跑相关测试并确认通过："]
            for (idx, path) in unverifiedPaths.prefix(maxListedFindings).enumerated() {
                lines.append("\(idx + 1). \(path)")
            }
            if unverifiedPaths.count > maxListedFindings {
                lines.append("（另有 \(unverifiedPaths.count - maxListedFindings) 个待验证文件一并核验）")
            }
            lines.append("验证通过后再交付。")
            return lines.joined(separator: "\n")
        }

        var lines: [String] = ["请修复以下静默风险\(titleSuffix)："]
        for (idx, finding) in substantive.prefix(maxListedFindings).enumerated() {
            let path = finding.filePath.trimmingCharacters(in: .whitespacesAndNewlines)
            let location: String = {
                if let line = finding.line, line > 0 {
                    return path.isEmpty ? "L\(line)" : "\(path):L\(line)"
                }
                return path.isEmpty ? "未知文件" : path
            }()
            let label = finding.label.trimmingCharacters(in: .whitespacesAndNewlines)
            let detail = finding.detail.trimmingCharacters(in: .whitespacesAndNewlines)
            let labelPart = label.isEmpty ? "" : "【\(label)】"
            lines.append("\(idx + 1). \(location) \(labelPart)\(detail)")
        }
        if substantive.count > maxListedFindings {
            lines.append("（另有 \(substantive.count - maxListedFindings) 处风险请一并排查）")
        }
        lines.append("修复后请重新运行相关编译与测试验证。")
        return lines.joined(separator: "\n")
    }
}

// MARK: - FileEditorLauncher

@MainActor
public enum FileEditorLauncher {
    private static let fallbackEditorPaths: [String] = [
        "/Applications/Cursor.app",
        "/Applications/Visual Studio Code.app",
        "/Applications/Sublime Text.app",
        "/System/Applications/TextEdit.app",
    ]
    private static let xedCLIPath = "/usr/bin/xed"
    private static let sublimeCLIPath = "/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"

    public static func editorLineDeepLinkURL(editorName: String, fileURL: URL, line: Int) -> URL? {
        guard line > 0, fileURL.isFileURL else { return nil }
        let normalizedName = editorName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let scheme: String
        switch normalizedName {
        case "visual studio code", "vs code", "code":
            scheme = "vscode"
        case "cursor":
            scheme = "cursor"
        case "antigravity":
            scheme = "antigravity"
        case "windsurf":
            scheme = "windsurf"
        case "zed":
            scheme = "zed"
        default:
            return nil
        }

        let rawPath = fileURL.path
        guard !rawPath.isEmpty,
              let encodedPath = rawPath.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else {
            return nil
        }
        return URL(string: "\(scheme)://file\(encodedPath):\(line)")
    }

    /// 优先尊重 macOS LaunchServices 为该文件类型绑定的系统默认打开方式
    ///（如 `.java` → IntelliJ IDEA、`.swift` → Xcode、`.ts` → Sublime Text / VS Code 等）；
    /// 仅当系统未注册任何默认应用时，才回落到已安装的通用文本编辑器。
    public static func resolvePreferredEditorURL(
        for fileURL: URL,
        preferredAgentType _: String? = nil
    ) -> URL? {
        if let systemDefault = NSWorkspace.shared.urlForApplication(toOpen: fileURL) {
            return systemDefault
        }
        let fm = FileManager.default
        for path in fallbackEditorPaths where fm.fileExists(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        return nil
    }

    @discardableResult
    public static func openFile(
        _ fileURL: URL,
        preferredAgentType _: String? = nil,
        line: Int? = nil
    ) -> String? {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true

        if let defaultAppURL = resolvePreferredEditorURL(for: fileURL) {
            let name = displayName(for: defaultAppURL)
            if let line, line > 0 {
                if let deepLinkURL = editorLineDeepLinkURL(editorName: name, fileURL: fileURL, line: line),
                   NSWorkspace.shared.open(deepLinkURL) {
                    return name
                }
                if name.lowercased() == "xcode",
                   FileManager.default.isExecutableFile(atPath: xedCLIPath) {
                    launchCLIAsync(executablePath: xedCLIPath, arguments: ["--line", "\(line)", fileURL.path])
                    return "Xcode"
                }
                if name.lowercased().contains("sublime"),
                   FileManager.default.isExecutableFile(atPath: sublimeCLIPath) {
                    launchCLIAsync(executablePath: sublimeCLIPath, arguments: ["\(fileURL.path):\(line)"])
                    return name
                }
            }
            NSWorkspace.shared.open([fileURL], withApplicationAt: defaultAppURL, configuration: config)
            return name
        }

        if NSWorkspace.shared.open(fileURL) {
            return "默认应用"
        }

        NSWorkspace.shared.activateFileViewerSelecting([fileURL])
        return "Finder"
    }

    private static func launchCLIAsync(executablePath: String, arguments: [String]) {
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executablePath)
            process.arguments = arguments
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            try? process.run()
        }
    }

    private static func displayName(for editorURL: URL) -> String {
        let rawName = editorURL.deletingPathExtension().lastPathComponent
        switch rawName.lowercased() {
        case "visual studio code": return "VS Code"
        default: return rawName.isEmpty ? "默认应用" : rawName
        }
    }
}
