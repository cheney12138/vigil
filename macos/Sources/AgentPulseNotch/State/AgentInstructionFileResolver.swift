import AppKit
import Foundation

// ============================================================================
// AgentInstructionFileResolver — 各 Agent 全局规范文件（AGENTS.md / CLAUDE.md 等）
// 路径解析与一键打开 / 定位工具，供手办展示台固定入口使用。
// ============================================================================

public struct AgentInstructionFileSpec: Equatable, Sendable {
    public let sourceId: String
    /// 展示台胶囊上的紧凑显示名（如 AGENTS.md / CLAUDE.md / instructions.md）
    public let shortLabel: String
    /// 展开后的绝对路径
    public let fileURL: URL
    /// ~/ 缩写展示路径
    public let displayPath: String
    /// 当前磁盘是否已存在
    public let exists: Bool
    /// 可选附属规则文件（例如 Claude Code 挂载的 ~/.vigil/agents/claude-code.md）
    public let secondaryFileURL: URL?
    public let secondaryDisplayPath: String?

    public init(
        sourceId: String,
        shortLabel: String,
        fileURL: URL,
        displayPath: String,
        exists: Bool,
        secondaryFileURL: URL? = nil,
        secondaryDisplayPath: String? = nil
    ) {
        self.sourceId = sourceId
        self.shortLabel = shortLabel
        self.fileURL = fileURL
        self.displayPath = displayPath
        self.exists = exists
        self.secondaryFileURL = secondaryFileURL
        self.secondaryDisplayPath = secondaryDisplayPath
    }
}

public enum AgentInstructionFileResolver {
    public static func resolve(
        sourceId: String,
        harnessPackPath: String? = nil,
        homeDirectory: String = NSHomeDirectory(),
        fileManager: FileManager = .default
    ) -> AgentInstructionFileSpec? {
        let normalizedId = sourceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalizedId.isEmpty else { return nil }

        let expandedHome = (homeDirectory as NSString).standardizingPath
        let resolvedPath: String

        if let rawOverride = harnessPackPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawOverride.isEmpty
        {
            resolvedPath = expandTilde(rawOverride, homeDirectory: expandedHome)
        } else {
            switch normalizedId {
            case "pi":
                resolvedPath = joinPath(expandedHome, ".pi/agent/AGENTS.md")
            case "claude-code", "claude":
                resolvedPath = joinPath(expandedHome, ".claude/CLAUDE.md")
            case "codex":
                resolvedPath = joinPath(expandedHome, ".codex/AGENTS.md")
            case "workbuddy":
                resolvedPath = joinPath(expandedHome, ".workbuddy/AGENTS.md")
            case "dsh":
                resolvedPath = joinPath(expandedHome, ".dsh/AGENTS.md")
            case "copilot":
                resolvedPath = joinPath(expandedHome, ".copilot/copilot-instructions.md")
            case "antigravity", "gemini":
                let primary = joinPath(expandedHome, ".gemini/config/AGENTS.md")
                let fallback = joinPath(expandedHome, ".gemini/GEMINI.md")
                if fileManager.fileExists(atPath: primary) {
                    resolvedPath = primary
                } else if fileManager.fileExists(atPath: fallback) {
                    resolvedPath = fallback
                } else {
                    resolvedPath = primary
                }
            default:
                return nil
            }
        }

        let fileURL = URL(fileURLWithPath: resolvedPath)
        let fileName = fileURL.lastPathComponent
        let shortLabel = fileName == "copilot-instructions.md" ? "instructions.md" : fileName
        let displayPath = compactTildePath(resolvedPath, homeDirectory: expandedHome)
        let exists = fileManager.fileExists(atPath: resolvedPath)

        var secondaryURL: URL?
        var secondaryDisplay: String?
        if normalizedId == "claude-code" || normalizedId == "claude" {
            let vigilClaudePath = joinPath(expandedHome, ".vigil/agents/claude-code.md")
            if fileManager.fileExists(atPath: vigilClaudePath) {
                secondaryURL = URL(fileURLWithPath: vigilClaudePath)
                secondaryDisplay = compactTildePath(vigilClaudePath, homeDirectory: expandedHome)
            }
        }

        return AgentInstructionFileSpec(
            sourceId: normalizedId,
            shortLabel: shortLabel,
            fileURL: fileURL,
            displayPath: displayPath,
            exists: exists,
            secondaryFileURL: secondaryURL,
            secondaryDisplayPath: secondaryDisplay
        )
    }

    /// 仅在文件不存在时创建父目录与空文件，绝不覆盖已有内容。
    @discardableResult
    public static func ensureFileExists(
        at fileURL: URL,
        fileManager: FileManager = .default
    ) -> Bool {
        if fileManager.fileExists(atPath: fileURL.path) {
            return true
        }
        let parentDir = fileURL.deletingLastPathComponent()
        do {
            try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
            return fileManager.createFile(atPath: fileURL.path, contents: Data(), attributes: nil)
        } catch {
            return false
        }
    }

    @MainActor
    @discardableResult
    public static func openInstructionFile(_ spec: AgentInstructionFileSpec) -> Bool {
        let ready = ensureFileExists(at: spec.fileURL)
        guard ready else {
            revealInFinder(spec)
            return false
        }
        if NSWorkspace.shared.open(spec.fileURL) {
            return true
        }
        NSWorkspace.shared.activateFileViewerSelecting([spec.fileURL])
        return false
    }

    @MainActor
    public static func openFileURL(_ url: URL) {
        if !NSWorkspace.shared.open(url) {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }

    @MainActor
    public static func revealInFinder(_ spec: AgentInstructionFileSpec) {
        let fm = FileManager.default
        if fm.fileExists(atPath: spec.fileURL.path) {
            NSWorkspace.shared.activateFileViewerSelecting([spec.fileURL])
            return
        }
        let parentDir = spec.fileURL.deletingLastPathComponent()
        if fm.fileExists(atPath: parentDir.path) {
            NSWorkspace.shared.open(parentDir)
        } else {
            NSWorkspace.shared.open(URL(fileURLWithPath: NSHomeDirectory()))
        }
    }

    @MainActor
    public static func copyPathToPasteboard(_ spec: AgentInstructionFileSpec) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(spec.displayPath, forType: .string)
    }

    private static func expandTilde(_ raw: String, homeDirectory: String) -> String {
        if raw == "~" {
            return homeDirectory
        }
        if raw.hasPrefix("~/") {
            return joinPath(homeDirectory, String(raw.dropFirst(2)))
        }
        return (raw as NSString).standardizingPath
    }

    private static func compactTildePath(_ path: String, homeDirectory: String) -> String {
        if path == homeDirectory {
            return "~"
        }
        let prefix = homeDirectory.hasSuffix("/") ? homeDirectory : homeDirectory + "/"
        if path.hasPrefix(prefix) {
            return "~/" + path.dropFirst(prefix.count)
        }
        return path
    }

    private static func joinPath(_ base: String, _ relative: String) -> String {
        URL(fileURLWithPath: base).appendingPathComponent(relative).standardizedFileURL.path
    }
}
