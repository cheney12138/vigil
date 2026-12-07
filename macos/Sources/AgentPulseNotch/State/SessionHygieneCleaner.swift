import AppKit
import Foundation

// ============================================================================
// SessionHygieneCleaner — 可逆废纸篓临时文件清理与路径安全双检门卫
// ----------------------------------------------------------------------------
// 硬红线：
//   1. 绝不使用 removeItem / rm -rf，统一使用 FileManager.default.trashItem。
//   2. 严格白名单双检（标准路径 + 解析符号链接后路径）：绝不误删工作区源码、.git、
//      会话流水 (.jsonl) 或数据库 (.sqlite/.db)。
// ============================================================================

public enum SessionHygieneCleaner {
    public struct TrashCleanupResult: Equatable, Sendable {
        public let trashedCount: Int
        public let skippedCount: Int
        public let freedBytes: Int64

        public init(trashedCount: Int, skippedCount: Int, freedBytes: Int64) {
            self.trashedCount = trashedCount
            self.skippedCount = skippedCount
            self.freedBytes = freedBytes
        }
    }

    private static let forbiddenExtensions: [String] = [
        ".jsonl",
        ".sqlite",
        ".db",
    ]

    public static func isSafeToTrash(
        path: String,
        workspaceCwd: String?,
        homeDirectory: String = NSHomeDirectory()
    ) -> Bool {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.hasPrefix("/") else {
            return false
        }

        // 在标准化前就拒绝任何 ".." 路径段，杜绝路径穿越绕过。
        let rawSegments = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        if rawSegments.contains("..") {
            return false
        }

        let trimmedHome = homeDirectory.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHome.isEmpty, trimmedHome.hasPrefix("/") else {
            return false
        }

        let targetURL = URL(fileURLWithPath: trimmed).standardizedFileURL
        let resolvedTargetURL = targetURL.resolvingSymlinksInPath().standardizedFileURL

        let homeURL = URL(fileURLWithPath: trimmedHome, isDirectory: true).standardizedFileURL
        let resolvedHomeURL = homeURL.resolvingSymlinksInPath().standardizedFileURL

        let candidatePaths = [
            stripTrailingSlash(targetURL.path),
            stripTrailingSlash(resolvedTargetURL.path),
        ]
        let homePaths = [
            stripTrailingSlash(homeURL.path),
            stripTrailingSlash(resolvedHomeURL.path),
        ]

        var workspacePaths: [String] = []
        if let rawCwd = workspaceCwd?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCwd.isEmpty {
            let cwdURL = URL(fileURLWithPath: rawCwd, isDirectory: true).standardizedFileURL
            let resolvedCwdURL = cwdURL.resolvingSymlinksInPath().standardizedFileURL
            workspacePaths = [
                stripTrailingSlash(cwdURL.path),
                stripTrailingSlash(resolvedCwdURL.path),
            ]
        }

        for candidate in candidatePaths {
            if candidate.isEmpty || candidate == "/" {
                return false
            }

            if homePaths.contains(candidate) {
                return false
            }

            for cwdPath in workspacePaths where !cwdPath.isEmpty {
                if isPath(candidate, insideOrEqualTo: cwdPath) {
                    return false
                }
            }

            let segments = candidate.split(separator: "/", omittingEmptySubsequences: true)
            if segments.contains(".git") || segments.contains("..") {
                return false
            }

            let lowerLast = (segments.last.map(String.init) ?? "").lowercased()
            if forbiddenExtensions.contains(where: { lowerLast.hasSuffix($0) }) {
                return false
            }

            guard isAllowlistedPath(candidate, homePaths: homePaths) else {
                return false
            }
        }

        return true
    }

    public static func trashTempItems(
        _ paths: [String],
        workspaceCwd: String?,
        homeDirectory: String = NSHomeDirectory()
    ) -> TrashCleanupResult {
        var trashedCount = 0
        var skippedCount = 0
        var freedBytes: Int64 = 0
        var seenPaths = Set<String>()
        let fm = FileManager.default

        for rawPath in paths {
            guard isSafeToTrash(
                path: rawPath,
                workspaceCwd: workspaceCwd,
                homeDirectory: homeDirectory
            ) else {
                skippedCount += 1
                continue
            }

            let url = URL(fileURLWithPath: rawPath.trimmingCharacters(in: .whitespacesAndNewlines))
                .standardizedFileURL
            let normalized = stripTrailingSlash(url.path)
            guard seenPaths.insert(normalized).inserted else {
                skippedCount += 1
                continue
            }

            guard fm.fileExists(atPath: normalized) else {
                skippedCount += 1
                continue
            }

            let itemSize = computeByteSize(at: url, fileManager: fm)
            do {
                try fm.trashItem(at: url, resultingItemURL: nil)
                trashedCount += 1
                freedBytes += itemSize
            } catch {
                skippedCount += 1
            }
        }

        return TrashCleanupResult(
            trashedCount: trashedCount,
            skippedCount: skippedCount,
            freedBytes: freedBytes
        )
    }

    @discardableResult
    public static func revealInFinder(path: String) -> Bool {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.hasPrefix("/") else {
            return false
        }
        let url = URL(fileURLWithPath: trimmed).standardizedFileURL
        guard FileManager.default.fileExists(atPath: url.path) else {
            return false
        }
        NSWorkspace.shared.activateFileViewerSelecting([url])
        return true
    }

    public static func formatBytes(_ bytes: Int64) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let kb = Double(clamped) / 1024.0
        if kb < 1024.0 {
            return "\(max(1, Int(round(kb)))) KB"
        }
        let mb = kb / 1024.0
        if mb < 1024.0 {
            return "\(max(1, Int(round(mb)))) MB"
        }
        let gb = mb / 1024.0
        return String(format: "%.1f GB", gb)
    }

    // MARK: - Private Helpers

    private static func isAllowlistedPath(_ candidate: String, homePaths: [String]) -> Bool {
        let staticPrefixes = [
            "/tmp/",
            "/private/tmp/",
            "/var/folders/",
            "/private/var/folders/",
        ]
        if staticPrefixes.contains(where: { candidate.hasPrefix($0) && candidate.count > $0.count }) {
            return true
        }

        for home in homePaths where !home.isEmpty {
            if isInsideAntigravityScratch(candidate, home: home) {
                return true
            }
        }

        return false
    }

    private static func isInsideAntigravityScratch(_ candidate: String, home: String) -> Bool {
        let brainPrefix = home == "/" ? "/.gemini/antigravity/brain/" : "\(home)/.gemini/antigravity/brain/"
        guard candidate.hasPrefix(brainPrefix) else {
            return false
        }
        let rest = String(candidate.dropFirst(brainPrefix.count))
        let segments = rest.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.count >= 2 else {
            return false
        }
        let sessionSegment = segments[0]
        guard !sessionSegment.isEmpty, sessionSegment != ".", sessionSegment != ".." else {
            return false
        }
        guard segments[1] == "scratch" else {
            return false
        }
        for segment in segments.dropFirst(2) {
            if segment.isEmpty || segment == "." || segment == ".." {
                return false
            }
        }
        return true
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

    private static func computeByteSize(at url: URL, fileManager: FileManager) -> Int64 {
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory) else {
            return 0
        }
        if !isDirectory.boolValue {
            let values = try? url.resourceValues(forKeys: [.fileSizeKey])
            return Int64(values?.fileSize ?? 0)
        }

        var total: Int64 = 0
        let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey]
        guard let enumerator = fileManager.enumerator(
            at: url,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles],
            errorHandler: nil
        ) else {
            return 0
        }
        for case let fileURL as URL in enumerator {
            guard let values = try? fileURL.resourceValues(forKeys: Set(keys)),
                  values.isRegularFile == true else {
                continue
            }
            total += Int64(values.fileSize ?? 0)
        }
        return total
    }
}
