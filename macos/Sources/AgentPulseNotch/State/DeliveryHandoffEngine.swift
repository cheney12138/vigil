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
                gitRoot = trimmedCwd
                gitRelativePath = target.displayPath
                labelPath = target.displayPath
                externalRepoName = nil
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

            // 工作区干净且文件属于已追踪文件时，若提供了波次开始时间，尝试回退读取本波次期间已提交的最近一次改动。
            if !isUntracked,
               statusResult.exitCode == 0,
               let thresholdMs = committedAfterEpochMs,
               thresholdMs > 0 {
                let logResult = await runGit(
                    cwd: gitRoot,
                    arguments: ["log", "-n", "1", "--format=%H%x09%h%x09%ct%x09%s", "--", gitRelativePath]
                )
                let logLine = logResult.stdout
                    .split(separator: "\n", omittingEmptySubsequences: true)
                    .first
                    .map(String.init) ?? ""
                let parts = logLine.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                if logResult.exitCode == 0,
                   parts.count >= 3,
                   !parts[0].isEmpty,
                   let commitSec = Double(parts[2].trimmingCharacters(in: .whitespacesAndNewlines)),
                   commitSec * 1000.0 >= thresholdMs - 60_000.0 {
                    let fullHash = parts[0].trimmingCharacters(in: .whitespacesAndNewlines)
                    let shortHash = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
                    let subject = parts.count > 3
                        ? parts[3...].joined(separator: "\t").trimmingCharacters(in: .whitespacesAndNewlines)
                        : ""
                    let showResult = await runGit(
                        cwd: gitRoot,
                        arguments: ["show", "--no-color", "--format=", "-U3", fullHash, "--", gitRelativePath]
                    )
                    if showResult.exitCode == 0,
                       !showResult.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        let parsed = GitDiffParser.parse(
                            showResult.stdout,
                            relativePath: labelPath,
                            maxLines: maxLines
                        )
                        if !parsed.lines.isEmpty {
                            let metaLine = GitDiffLine(
                                id: -1,
                                kind: .meta,
                                text: "已提交改动 · \(shortHash)\(subject.isEmpty ? "" : " \(subject)")",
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

    // MARK: - Private Helpers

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

    public init(
        repoPath: String,
        repoDisplayName: String,
        actionKind: ApprovalGitActionKind
    ) {
        self.repoPath = repoPath
        self.repoDisplayName = repoDisplayName
        self.actionKind = actionKind
    }
}

public struct ApprovalChangedFileItem: Identifiable, Equatable, Sendable {
    public var id: String { relativePath }
    public let relativePath: String
    public let statusCode: String
    public let addedCount: Int
    public let removedCount: Int
    public let preview: FileDiffPreview

    public init(
        relativePath: String,
        statusCode: String,
        addedCount: Int,
        removedCount: Int,
        preview: FileDiffPreview
    ) {
        self.relativePath = relativePath
        self.statusCode = statusCode
        self.addedCount = addedCount
        self.removedCount = removedCount
        self.preview = preview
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

    public var hasTruncatedFiles: Bool {
        totalFileCount > files.count
    }

    public init(
        repoPath: String,
        repoDisplayName: String,
        scopeLabel: String,
        commitSummary: String?,
        files: [ApprovalChangedFileItem],
        emptyReason: String?,
        totalFileCount: Int? = nil,
        maxLinesPerFileLimit: Int = 80
    ) {
        self.repoPath = repoPath
        self.repoDisplayName = repoDisplayName
        self.scopeLabel = scopeLabel
        self.commitSummary = commitSummary
        self.files = files
        self.emptyReason = emptyReason
        self.totalFileCount = max(files.count, totalFileCount ?? files.count)
        self.maxLinesPerFileLimit = max(1, maxLinesPerFileLimit)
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

    public static func extractInspectableGitRepo(
        command: String?,
        fallbackCwd: String
    ) -> ApprovalGitDiffTarget? {
        guard let rawCommand = command?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawCommand.isEmpty else {
            return nil
        }

        let trimmedFallback = normalizePath(fallbackCwd)
        let segments = splitShellSegments(rawCommand)
        var lastCdPath: String? = nil
        var matchedActionKind: ApprovalGitActionKind? = nil
        var matchedRepoPath: String? = nil

        for segment in segments {
            let tokens = tokenizeShellWords(segment)
            guard !tokens.isEmpty else { continue }

            if tokens[0] == "cd", tokens.count >= 2, tokens[1] != "-" {
                let resolvedCd = resolvePath(tokens[1], base: lastCdPath ?? trimmedFallback)
                if !resolvedCd.isEmpty {
                    lastCdPath = resolvedCd
                }
                continue
            }

            if let gitCommand = parseGitCommand(tokens: tokens, baseDir: lastCdPath ?? trimmedFallback),
               writeSubcommands.contains(gitCommand.subcommand) {
                let kind: ApprovalGitActionKind
                switch gitCommand.subcommand {
                case "push":
                    kind = .push
                case "commit":
                    kind = .commit
                default:
                    kind = .stageOrWrite
                }
                if let current = matchedActionKind {
                    if actionPriority(kind) > actionPriority(current) {
                        matchedActionKind = kind
                    }
                } else {
                    matchedActionKind = kind
                }
                if let explicitC = gitCommand.explicitDirectory, !explicitC.isEmpty {
                    matchedRepoPath = explicitC
                } else if matchedRepoPath == nil {
                    matchedRepoPath = lastCdPath ?? trimmedFallback
                }
            }
        }

        guard let actionKind = matchedActionKind else {
            return nil
        }

        let resolvedRepo = normalizePath(matchedRepoPath ?? lastCdPath ?? trimmedFallback)
        guard !resolvedRepo.isEmpty else {
            return nil
        }

        return ApprovalGitDiffTarget(
            repoPath: resolvedRepo,
            repoDisplayName: meaningfulRepoDisplayName(from: resolvedRepo),
            actionKind: actionKind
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
                    scopeLabel: target.actionKind == .push ? "即将推送的提交改动" : "本次待提交改动",
                    commitSummary: nil,
                    files: [],
                    emptyReason: reason,
                    totalFileCount: 0,
                    maxLinesPerFileLimit: lineLimit
                )
            }

            let rawTopLevel = topLevelResult.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            let repoRoot = rawTopLevel.isEmpty ? target.repoPath : rawTopLevel

            let statusResult = await FileDiffReader.runGit(
                cwd: repoRoot,
                arguments: ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"]
            )

            if statusResult.exitCode == 0 {
                let entries = parsePorcelainEntries(statusResult.stdout)
                if !entries.isEmpty {
                    var items: [ApprovalChangedFileItem] = []
                    items.reserveCapacity(min(entries.count, fileLimit))

                    for entry in entries.prefix(fileLimit) {
                        let preview: FileDiffPreview
                        if entry.statusCode == "??" {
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
                                relativePath: entry.relativePath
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
                                preview: preview
                            )
                        )
                    }

                    return ApprovalRepoDiffSnapshot(
                        repoPath: repoRoot,
                        repoDisplayName: target.repoDisplayName,
                        scopeLabel: "本次待提交改动",
                        commitSummary: nil,
                        files: items,
                        emptyReason: items.isEmpty ? "工作区暂无可预览的文本改动" : nil,
                        totalFileCount: entries.count,
                        maxLinesPerFileLimit: lineLimit
                    )
                }
            }

            if target.actionKind == .push {
                let upstreamLog = await FileDiffReader.runGit(
                    cwd: repoRoot,
                    arguments: ["log", "--oneline", "-n", "5", "@{u}..HEAD"]
                )
                let hasUpstream = upstreamLog.exitCode == 0

                let commitSummary: String?
                let rawMultiDiff: String
                if hasUpstream {
                    commitSummary = nonEmptyTrimmed(upstreamLog.stdout)
                    let diffRes = await FileDiffReader.runGit(
                        cwd: repoRoot,
                        arguments: ["-c", "core.quotePath=false", "diff", "--no-color", "-U3", "@{u}..HEAD"]
                    )
                    rawMultiDiff = diffRes.exitCode == 0 ? diffRes.stdout : ""
                } else {
                    let headLog = await FileDiffReader.runGit(
                        cwd: repoRoot,
                        arguments: ["log", "--oneline", "-n", "3", "HEAD"]
                    )
                    commitSummary = headLog.exitCode == 0 ? nonEmptyTrimmed(headLog.stdout) : nil
                    let showRes = await FileDiffReader.runGit(
                        cwd: repoRoot,
                        arguments: ["-c", "core.quotePath=false", "show", "--no-color", "-U3", "--format=", "HEAD"]
                    )
                    rawMultiDiff = showRes.exitCode == 0 ? showRes.stdout : ""
                }

                let sections = splitMultiFileUnifiedDiff(rawMultiDiff)
                let items: [ApprovalChangedFileItem] = sections.prefix(fileLimit).map { section in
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
                        preview: preview
                    )
                }

                return ApprovalRepoDiffSnapshot(
                    repoPath: repoRoot,
                    repoDisplayName: target.repoDisplayName,
                    scopeLabel: "即将推送的提交改动",
                    commitSummary: commitSummary,
                    files: items,
                    emptyReason: items.isEmpty ? "当前分支暂无待推送的文件改动" : nil,
                    totalFileCount: sections.count,
                    maxLinesPerFileLimit: lineLimit
                )
            }

            return ApprovalRepoDiffSnapshot(
                repoPath: repoRoot,
                repoDisplayName: target.repoDisplayName,
                scopeLabel: "本次待提交改动",
                commitSummary: nil,
                files: [],
                emptyReason: "工作区干净，暂无未提交的代码改动",
                totalFileCount: 0,
                maxLinesPerFileLimit: lineLimit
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

    private static func meaningfulRepoDisplayName(from repoPath: String) -> String {
        let components = URL(fileURLWithPath: repoPath)
            .standardizedFileURL
            .pathComponents
            .filter { $0 != "/" && !$0.isEmpty }
        return components.last(where: { $0.lowercased() != "workdir" })
            ?? "仓库"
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

    private static func splitShellSegments(_ command: String) -> [String] {
        var segments: [String] = []
        var current = ""
        var quote: Character? = nil
        var escaped = false
        let chars = Array(command)
        var i = 0

        while i < chars.count {
            let ch = chars[i]
            if escaped {
                current.append(ch)
                escaped = false
                i += 1
                continue
            }
            if ch == "\\", quote != "'" {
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
            if ch == ";" || ch == "\n" {
                segments.append(current)
                current = ""
                i += 1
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

    private static func tokenizeShellWords(_ segment: String) -> [String] {
        var tokens: [String] = []
        var current = ""
        var hasToken = false
        var quote: Character? = nil
        var escaped = false

        for ch in segment {
            if escaped {
                current.append(ch)
                hasToken = true
                escaped = false
                continue
            }
            if ch == "\\", quote != "'" {
                escaped = true
                hasToken = true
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
    ) -> (subcommand: String, explicitDirectory: String?)? {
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
            return (tok.lowercased(), explicitDirectory)
        }
        return nil
    }

    private static func parsePorcelainEntries(
        _ stdout: String
    ) -> [(statusCode: String, relativePath: String)] {
        let lines = stdout.split(separator: "\n", omittingEmptySubsequences: true)
        var result: [(statusCode: String, relativePath: String)] = []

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
            result.append((statusCode, rawPath))
        }
        return result
    }

    private static func loadTrackedFileDiff(
        repoRoot: String,
        relativePath: String
    ) async -> String {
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

    private static func splitMultiFileUnifiedDiff(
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
                } else if line.hasPrefix("+++ b/") {
                    plusPath = String(line.dropFirst(6))
                } else if line.hasPrefix("--- a/") {
                    minusPath = String(line.dropFirst(6))
                } else if line.hasPrefix("rename to ") {
                    renameToPath = String(line.dropFirst(10))
                }
            }

            let resolvedPath: String?
            if statusCode == "D" {
                resolvedPath = minusPath ?? plusPath
            } else {
                resolvedPath = plusPath ?? renameToPath ?? minusPath ?? fallbackPathFromDiffHeader(header)
            }
            guard let relativePath = resolvedPath, !relativePath.isEmpty else {
                return nil
            }
            return (relativePath, statusCode, sectionLines.joined(separator: "\n"))
        }
    }

    private static func fallbackPathFromDiffHeader(_ header: String) -> String? {
        guard let bRange = header.range(of: " b/", options: .backwards) else { return nil }
        let path = String(header[bRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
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

// MARK: - SessionHygieneRolloverCopy

/// 会话体检提醒的轻重分级：
/// - `.compactRecoverable`：窗口较新、主因是活跃图片堆叠导致变慢，`/compact` 清图即可恢复，不必强制废弃窗口；
/// - `.rolloverRecommended`：已达换窗水位（高底噪 / 缓存持续失效 / 多项指标复合超标等），显眼提醒但色调克制；
/// - `.urgentRollover`：高水位叠加报错循环等真正非切不可的严重劣化，才启用高优先级珊瑚红标。
public enum SessionHygieneGuidanceTier: String, Equatable, Sendable {
    case compactRecoverable
    case rolloverRecommended
    case urgentRollover
}

/// 换窗/减负提醒文案解析：明确区分「可先 `/compact` 清图恢复」与「建议开新窗」，
/// 在保证一眼看清原因与指标的前提下，克制用色、轻重分明。
public struct SessionHygieneRolloverCopy: Equatable, Sendable {
    public let tier: SessionHygieneGuidanceTier
    public let badgeTitle: String
    public let cardTitle: String
    public let peekTitle: String
    public let metricsLine: String
    public let compactMetrics: String
    public let primaryActionTitle: String
    public let compactActionTitle: String
    public let secondaryHandoffTitle: String?
    public let copiedToast: String
    public let handoffCopiedToast: String

    public var isCompactRecoverable: Bool {
        tier == .compactRecoverable
    }

    public static func resolve(for hygiene: SessionHygieneReport) -> SessionHygieneRolloverCopy {
        let alertCodes = Set(
            hygiene.reasons
                .filter { $0.severity == "alert" }
                .map(\.reasonCode)
        )
        let allCodes = Set(hygiene.reasons.map(\.reasonCode))
        let primaryCode = hygiene.reasons.first(where: { $0.severity == "alert" })?.reasonCode
            ?? hygiene.reasons.first?.reasonCode
            ?? .unknown

        // 判定是否属于「新窗尚未反复压缩（< 2 次），可先 /compact 释放空间恢复」：
        // 1) 活跃多模态图片过载（清图提速）；
        // 2) 纯上下文打满（contextFillHigh）且无报错循环 / 高残留底噪 / 缓存崩坏 / 多项复合恶化。
        let hasActiveImageLoad = allCodes.contains(.multimodalBloat) || (hygiene.activeWindowImageCount ?? 0) >= 6
        let hasUnrecoverableSignal = alertCodes.contains(.memoryDriftCompounded)
            || alertCodes.contains(.compactionFloorHigh)
            || alertCodes.contains(.cacheThrashing)
            || alertCodes.contains(.multiWatchCompounded)
            || allCodes.contains(.compactionFloorHigh)
        let isFreshCompactRecoverableContext = alertCodes.contains(.contextFillHigh)
            && hygiene.compactionCount < 2
            && !hasUnrecoverableSignal
        let isFreshCompactRecoverableImages = hasActiveImageLoad
            && !isFreshCompactRecoverableContext
            && hygiene.compactionCount < 2
            && !hasUnrecoverableSignal
        let isFreshCompactRecoverable = isFreshCompactRecoverableContext || isFreshCompactRecoverableImages

        let tier: SessionHygieneGuidanceTier
        if alertCodes.contains(.memoryDriftCompounded) {
            tier = .urgentRollover
        } else if isFreshCompactRecoverable {
            tier = .compactRecoverable
        } else {
            tier = .rolloverRecommended
        }

        let badgeTitle: String
        let cardTitle: String
        let peekTitle: String
        switch tier {
        case .compactRecoverable:
            badgeTitle = "可先 /compact"
            if isFreshCompactRecoverableContext {
                if let ratio = hygiene.contextFillRatio, ratio > 0 {
                    let pct = Int((min(1.0, ratio) * 100).rounded())
                    cardTitle = "上下文已达 \(pct)% · 尚未反复压缩，可先 /compact 释放空间"
                    peekTitle = "上下文已达 \(pct)% · 可先 /compact"
                } else {
                    cardTitle = "上下文接近上限 · 尚未反复压缩，可先 /compact 释放空间"
                    peekTitle = "上下文接近上限 · 可先 /compact"
                }
            } else {
                cardTitle = "活跃图片较多 · 已拖慢响应，建议先 /compact 清图"
                peekTitle = "活跃图片较多 · 已拖慢响应"
            }
        case .urgentRollover:
            badgeTitle = "立即开新窗"
            cardTitle = "高水位叠加报错循环 · 效率骤降，建议立即开新窗"
            peekTitle = "高水位报错循环 · 建议立即开新窗"
        case .rolloverRecommended:
            badgeTitle = "建议开新窗"
            switch primaryCode {
            case .multiWatchCompounded:
                cardTitle = "上下文与响应已超水位 · 运行效率明显下降，建议开新窗"
                peekTitle = "上下文与响应超水位 · 建议开新窗"
            case .contextFillHigh:
                if hygiene.compactionCount >= 2 {
                    cardTitle = "已压缩 \(hygiene.compactionCount) 次且上下文达高水位 · 再压易失真，建议开新窗"
                    peekTitle = "已压缩 \(hygiene.compactionCount) 次且近上限 · 建议开新窗"
                } else {
                    cardTitle = "上下文已达高水位 · 易失真变慢，建议开新窗"
                    peekTitle = "上下文达高水位 · 建议开新窗"
                }
            case .latencyDegraded:
                cardTitle = "响应明显变慢 · 会话偏重影响效率，建议开新窗"
                peekTitle = "响应明显变慢 · 建议开新窗"
            case .cacheThrashing:
                cardTitle = "缓存持续未命中 · 每轮重算拖慢响应，建议开新窗"
                peekTitle = "缓存持续未命中 · 建议开新窗"
            case .compactionFloorHigh:
                cardTitle = "压缩后残留仍高 · 越聊越重，建议开新窗"
                peekTitle = "压缩残留过高 · 建议开新窗"
            case .multimodalBloat:
                if hygiene.compactionCount >= 2 {
                    cardTitle = "已压缩 \(hygiene.compactionCount) 次且图片偏重 · 再压易失真，建议开新窗"
                    peekTitle = "已压缩 \(hygiene.compactionCount) 次且图片偏重 · 建议开新窗"
                } else {
                    cardTitle = "图片负载过重且已拖慢 · 建议收口后开新窗"
                    peekTitle = "图片负载过重 · 建议开新窗"
                }
            case .memoryDriftCompounded:
                cardTitle = "高水位叠加报错循环 · 建议立即开新窗"
                peekTitle = "高水位报错循环 · 建议立即开新窗"
            case .compactionCountHigh, .diskFootprintBloat, .unknown:
                cardTitle = "会话已达换窗水位 · 影响运行效率，建议开新窗"
                peekTitle = "会话已达换窗水位 · 建议开新窗"
            }
        }

        let trimmedSummary = hygiene.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        var cardParts: [String] = []
        if !trimmedSummary.isEmpty {
            cardParts.append(trimmedSummary)
        }
        if hygiene.compactionCount >= 4, !trimmedSummary.contains("压缩") {
            cardParts.append("已压缩 \(hygiene.compactionCount) 次")
        }
        if let totalBytes = hygiene.totalFootprintBytes {
            let irreversible = max(0, totalBytes - (hygiene.tempFileBytes ?? 0))
            if irreversible >= 50 * 1024 * 1024, !trimmedSummary.contains("日志") {
                cardParts.append("日志 \(SessionHygieneCleaner.formatBytes(irreversible))")
            }
        }

        let metricsLine: String = {
            if !cardParts.isEmpty {
                return cardParts.joined(separator: " · ")
            }
            if let tokens = hygiene.latestContextTokens, tokens > 0 {
                return "当前上下文约 \(WaveTelemetryFormatter.compactTokenLabel(tokens))"
            }
            return tier == .compactRecoverable
                ? (isFreshCompactRecoverableContext
                    ? "压缩历史上下文可快速释放窗口空间，继续在当前窗口推进"
                    : "压缩后会把历史原图转为纯文本摘要，响应速度可立刻恢复")
                : "新建对话窗口可清空历史负载并恢复响应速度"
        }()

        let compactMetrics = !trimmedSummary.isEmpty ? trimmedSummary : metricsLine
        let handoffToast = "交接摘要已复制 ✓ 请直接新建对话窗口粘贴继续"

        if tier == .compactRecoverable {
            return SessionHygieneRolloverCopy(
                tier: tier,
                badgeTitle: badgeTitle,
                cardTitle: cardTitle,
                peekTitle: peekTitle,
                metricsLine: metricsLine,
                compactMetrics: compactMetrics,
                primaryActionTitle: "复制 /compact",
                compactActionTitle: "复制 /compact",
                secondaryHandoffTitle: "开新窗摘要",
                copiedToast: isFreshCompactRecoverableContext
                    ? "已复制 /compact ✓ 贴入当前对话即可压缩释放空间"
                    : "已复制 /compact ✓ 贴入当前对话即可清理历史图片提速",
                handoffCopiedToast: handoffToast
            )
        }

        return SessionHygieneRolloverCopy(
            tier: tier,
            badgeTitle: badgeTitle,
            cardTitle: cardTitle,
            peekTitle: peekTitle,
            metricsLine: metricsLine,
            compactMetrics: compactMetrics,
            primaryActionTitle: "复制摘要 · 开新窗",
            compactActionTitle: "复制摘要·开新窗",
            secondaryHandoffTitle: nil,
            copiedToast: handoffToast,
            handoffCopiedToast: handoffToast
        )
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
        return String(format: "%.2fM tok", locale: posixLocale, Double(clamped) / 1_000_000.0)
    }

    public static func compactCostLabel(_ usd: Double?) -> String? {
        guard let usd, usd.isFinite, usd >= 0.01 else { return nil }
        return "~$" + String(format: "%.2f", locale: posixLocale, usd)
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
        var lines: [String] = []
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
        hygiene: SessionHygieneReport,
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
        let hygieneSummary = nonEmptyTrimmed(hygiene.summary)
            ?? nonEmptyTrimmed(hygiene.headline)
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

    public static func buildStopLossHandoff(
        wave: WorkWave,
        workspaceName: String? = nil,
        workspaceCwd: String? = nil,
        sessions: [LiveSessionSnapshot] = [],
        probeDisk: Bool = true,
        homeDirectory: String = NSHomeDirectory(),
        environment: [String: String] = ProcessInfo.processInfo.environment,
        fileManager: FileManager = .default
    ) -> String {
        var intro: [String] = [
            "> **上下文/预算止损接力说明**",
        ]

        if let telemetry = wave.liveTelemetry {
            var telemetryParts: [String] = []
            if let summary = WaveTelemetryFormatter.compactSummary(telemetry) {
                telemetryParts.append(summary)
            }
            if let ratio = telemetry.contextFillRatio, ratio.isFinite, ratio > 0 {
                let pct = Int(round(ratio * 100))
                if let latest = telemetry.latestContextTokens,
                   let window = telemetry.contextWindowTokens,
                   latest > 0, window > 0 {
                    telemetryParts.append("上下文水位 \(pct)%（\(WaveTelemetryFormatter.compactTokenLabel(latest)) / \(WaveTelemetryFormatter.compactTokenLabel(window))）")
                } else if ratio < 0.65 {
                    telemetryParts.append("上下文水位 \(pct)%")
                }
            }
            if let model = nonEmptyTrimmed(telemetry.model) {
                telemetryParts.append("模型 `\(model)`")
            }
            if !telemetryParts.isEmpty {
                intro.append("> - **本波消耗**：\(telemetryParts.joined(separator: " · "))")
            }

            if let alert = telemetry.budgetAlert {
                let reason = nonEmptyTrimmed(alert.reason)
                let suggestion = nonEmptyTrimmed(alert.suggestion)
                if let reason, let suggestion {
                    intro.append("> - **止损原因**：\(singleLine(reason))（\(singleLine(suggestion))）")
                } else if let detail = reason ?? suggestion {
                    intro.append("> - **止损原因**：\(singleLine(detail))")
                }
            }
        }

        intro.append("> - **接力指令**：请直接基于当前工作区现状继续收尾，**不要重复探索已读文件或从头重做**。")

        let body = buildBody(
            wave: wave,
            workspaceName: workspaceName,
            workspaceCwd: workspaceCwd,
            workspaceHeadline: nil,
            sessions: sessions,
            probeDisk: probeDisk,
            homeDirectory: homeDirectory,
            environment: environment,
            fileManager: fileManager
        )
        return intro.joined(separator: "\n") + "\n\n" + body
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
