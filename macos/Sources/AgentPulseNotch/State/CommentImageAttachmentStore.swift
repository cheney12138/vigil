import AppKit
import Foundation
import ImageIO

/// 外部任务评论与纠偏附件元数据（支持图片与任意本地文件引用）。
public struct CommentImageAttachment: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let filePath: String
    public let fileName: String
    public let isManagedTempFile: Bool

    public var isImage: Bool {
        CommentImageAttachmentStore.isImagePath(filePath)
            || CommentImageAttachmentStore.isImagePath(fileName)
    }

    public init(
        id: UUID = UUID(),
        filePath: String,
        fileName: String,
        isManagedTempFile: Bool
    ) {
        self.id = id
        self.filePath = filePath
        self.fileName = fileName
        self.isManagedTempFile = isManagedTempFile
    }
}

/// 评论区剪贴板贴图 / 本地文件引用暂存与生命周期管理工具。
public enum CommentImageAttachmentStore {
    public static let maxAttachments = 8
    public static let maxFileSizeBytes = 20 * 1024 * 1024
    public static let supportedExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "heic", "tiff", "bmp",
    ]

    public static func isImageExtension(_ ext: String) -> Bool {
        let normalized = ext.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
        return !normalized.isEmpty && supportedExtensions.contains(normalized)
    }

    public static func isImagePath(_ filePath: String) -> Bool {
        let ext = (filePath as NSString).pathExtension
        return isImageExtension(ext)
    }

    /// 托管临时附件目录：`~/.agentpulse/comment-attachments/`
    public static var defaultStagingDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".agentpulse", isDirectory: true)
            .appendingPathComponent("comment-attachments", isDirectory: true)
    }

    /// 检查剪贴板当前是否包含可粘贴的图片（不写入磁盘，用于数量上限预判）。
    public static func pasteboardContainsImage(
        _ pasteboard: NSPasteboard = .general,
        preferImageWhenMixed: Bool = false
    ) -> Bool {
        if let urls = pasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL], urls.contains(where: { isValidLocalImageFile($0) }) {
            return true
        }

        let types = Set(pasteboard.types ?? [])
        let rawString = pasteboard.string(forType: .string)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !preferImageWhenMixed && !rawString.isEmpty && !isLikelyImageCompanionString(rawString) {
            return false
        }

        if let urls = pasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL], !urls.isEmpty, !types.contains(.png) {
            return false
        }

        return types.contains(.png) || types.contains(.tiff) || NSImage.canInit(with: pasteboard)
    }

    /// 优先提取剪贴板中的图片文件 URL，其次提取内存图片数据（PNG / TIFF / NSImage），
    /// 写入托管目录并返回附件对象；若剪贴板为普通文本或无图片则返回 `nil`。
    public static func pasteImageFromPasteboard(
        _ pasteboard: NSPasteboard = .general,
        stagingDir: URL? = nil,
        preferImageWhenMixed: Bool = false
    ) -> CommentImageAttachment? {
        let resolvedDir = stagingDir ?? defaultStagingDirectory

        // 1. 优先检查文件 URL（复制图片文件或部分截图工具产出临时文件）
        let fileURLs = (pasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL]) ?? []

        for url in fileURLs {
            if let staged = copyImageFileToStaging(url, stagingDir: resolvedDir, prefix: "paste") {
                return staged
            }
        }

        // 2. 检查内存图片数据（macOS 截图 ⌘⌃⇧4、CleanShot、Snipaste、微信/大象截图等）
        let types = Set(pasteboard.types ?? [])
        let rawString = pasteboard.string(forType: .string)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !preferImageWhenMixed && !rawString.isEmpty && !isLikelyImageCompanionString(rawString) {
            return nil
        }

        // 若剪贴板携带了非图片文件 URL（如 Finder 复制源码文件）且无显式 PNG 数据，避免误贴 Finder 文件图标 TIFF
        if !fileURLs.isEmpty && !types.contains(.png) {
            return nil
        }

        let hasImageType = types.contains(.png)
            || types.contains(.tiff)
            || NSImage.canInit(with: pasteboard)
        guard hasImageType else {
            return nil
        }

        if let pngData = pasteboard.data(forType: .png),
           !pngData.isEmpty,
           pngData.count <= maxFileSizeBytes {
            return writePngDataToStaging(pngData, stagingDir: resolvedDir)
        }

        if let tiffData = pasteboard.data(forType: .tiff),
           !tiffData.isEmpty,
           let rep = NSBitmapImageRep(data: tiffData),
           let pngData = rep.representation(using: .png, properties: [:]),
           !pngData.isEmpty,
           pngData.count <= maxFileSizeBytes {
            return writePngDataToStaging(pngData, stagingDir: resolvedDir)
        }

        if let image = NSImage(pasteboard: pasteboard),
           let tiffData = image.tiffRepresentation,
           let rep = NSBitmapImageRep(data: tiffData),
           let pngData = rep.representation(using: .png, properties: [:]),
           !pngData.isEmpty,
           pngData.count <= maxFileSizeBytes {
            return writePngDataToStaging(pngData, stagingDir: resolvedDir)
        }

        return nil
    }

    /// 将用户通过 `NSOpenPanel` 等途径选择的本地图片校验并暂存到托管目录。
    public static func stageLocalImageFile(
        _ url: URL,
        stagingDir: URL? = nil
    ) -> CommentImageAttachment? {
        let resolvedDir = stagingDir ?? defaultStagingDirectory
        return copyImageFileToStaging(url, stagingDir: resolvedDir, prefix: "paste")
    }

    /// 将用户选择的本地附件统一标准化：
    /// - 有效图片文件：沿用托管目录拷贝（`isManagedTempFile: true`）；
    /// - 其他常规本地文件：直接引用真实磁盘路径（`isManagedTempFile: false`），绝不误删用户原文件；
    /// - 目录、空文件、不可读文件或超过 20 MB 的文件返回 `nil`。
    public static func stageLocalAttachmentFile(
        _ url: URL,
        stagingDir: URL? = nil
    ) -> CommentImageAttachment? {
        let resolvedDir = stagingDir ?? defaultStagingDirectory
        if isValidLocalImageFile(url) {
            return copyImageFileToStaging(url, stagingDir: resolvedDir, prefix: "paste")
        }

        guard url.isFileURL else { return nil }
        let standardizedURL = url.standardizedFileURL
        let resolvedURL = standardizedURL.resolvingSymlinksInPath()
        let resolvedPath = resolvedURL.path
        guard FileManager.default.isReadableFile(atPath: resolvedPath),
              let attrs = try? FileManager.default.attributesOfItem(atPath: resolvedPath),
              (attrs[.type] as? FileAttributeType) == .typeRegular,
              let fileSize = (attrs[.size] as? NSNumber)?.intValue,
              fileSize > 0,
              fileSize <= maxFileSizeBytes else {
            return nil
        }

        let displayName = standardizedURL.lastPathComponent.isEmpty
            ? resolvedURL.lastPathComponent
            : standardizedURL.lastPathComponent
        return CommentImageAttachment(
            filePath: resolvedPath,
            fileName: displayName,
            isManagedTempFile: false
        )
    }

    /// 仅删除 `isManagedTempFile == true` 且位于托管目录内的临时文件，绝不误删外部原始文件。
    public static func removeManagedTempFile(
        _ attachment: CommentImageAttachment,
        stagingDir: URL? = nil
    ) {
        guard attachment.isManagedTempFile else { return }
        let resolvedDir = (stagingDir ?? defaultStagingDirectory)
            .standardizedFileURL
            .resolvingSymlinksInPath()
        let resolvedFile = URL(fileURLWithPath: attachment.filePath)
            .standardizedFileURL
            .resolvingSymlinksInPath()

        let dirPath = resolvedDir.path.hasSuffix("/") ? resolvedDir.path : resolvedDir.path + "/"
        guard resolvedFile.path.hasPrefix(dirPath) else { return }

        try? FileManager.default.removeItem(at: resolvedFile)
    }

    /// 批量清理托管临时文件（用于取消编辑或视图销毁时清理未发送附件）。
    public static func removeManagedTempFiles(
        _ attachments: [CommentImageAttachment],
        stagingDir: URL? = nil
    ) {
        for attachment in attachments {
            removeManagedTempFile(attachment, stagingDir: stagingDir)
        }
    }

    /// 生成轻量缩略图，避免在 SwiftUI 视图刷新时重复全量解码大图。
    public static func loadThumbnail(at filePath: String, maxPixelSize: Int = 64) -> NSImage? {
        guard isImagePath(filePath) else { return nil }
        let url = URL(fileURLWithPath: filePath)
        if let source = CGImageSourceCreateWithURL(url as CFURL, nil) {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            ]
            if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
                return NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height))
            }
        }
        return NSImage(contentsOfFile: filePath)
    }

    // MARK: - Private Helpers

    /// 判断伴生文本是否仅为单行图片文件名或图片 URL（例如浏览器「拷贝图片」或部分截图工具附带的元数据字符串），
    /// 避免这类伴生文本阻断 `⌘V` 贴图，同时确保真正的正文/代码文本复制不被误拦截。
    private static func isLikelyImageCompanionString(_ text: String) -> Bool {
        guard !text.isEmpty, !text.contains("\n"), !text.contains("\r"), text.count <= 512 else {
            return false
        }
        let lower = text.lowercased()
        let pathPortion: String
        if let url = URL(string: text),
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https" || scheme == "file" {
            pathPortion = url.path.lowercased()
        } else {
            pathPortion = lower
        }
        return supportedExtensions.contains { pathPortion.hasSuffix(".\($0)") }
    }

    private static func isValidLocalImageFile(_ url: URL) -> Bool {
        guard url.isFileURL else { return false }
        let ext = url.pathExtension.lowercased()
        guard supportedExtensions.contains(ext) else { return false }

        let path = url.standardizedFileURL.path
        guard FileManager.default.isReadableFile(atPath: path) else { return false }
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: path),
              (attrs[.type] as? FileAttributeType) == .typeRegular,
              let fileSize = (attrs[.size] as? NSNumber)?.intValue,
              fileSize > 0,
              fileSize <= maxFileSizeBytes else {
            return false
        }
        return true
    }

    private static func copyImageFileToStaging(
        _ url: URL,
        stagingDir: URL,
        prefix: String
    ) -> CommentImageAttachment? {
        guard isValidLocalImageFile(url) else { return nil }
        guard ensureStagingDirectory(stagingDir) else { return nil }

        let ext = url.pathExtension.lowercased()
        let fileName = makeStagedFileName(prefix: prefix, ext: ext)
        let destinationURL = stagingDir.appendingPathComponent(fileName, isDirectory: false)
        do {
            try FileManager.default.copyItem(at: url, to: destinationURL)
            let displayName = url.lastPathComponent.isEmpty ? fileName : url.lastPathComponent
            return CommentImageAttachment(
                filePath: destinationURL.standardizedFileURL.path,
                fileName: displayName,
                isManagedTempFile: true
            )
        } catch {
            return nil
        }
    }

    private static func writePngDataToStaging(
        _ pngData: Data,
        stagingDir: URL
    ) -> CommentImageAttachment? {
        guard !pngData.isEmpty, pngData.count <= maxFileSizeBytes else { return nil }
        guard ensureStagingDirectory(stagingDir) else { return nil }

        let fileName = makeStagedFileName(prefix: "paste", ext: "png")
        let destinationURL = stagingDir.appendingPathComponent(fileName, isDirectory: false)
        do {
            try pngData.write(to: destinationURL, options: [.atomic])
            return CommentImageAttachment(
                filePath: destinationURL.standardizedFileURL.path,
                fileName: fileName,
                isManagedTempFile: true
            )
        } catch {
            return nil
        }
    }

    private static func makeStagedFileName(prefix: String, ext: String) -> String {
        let epochMs = Int64(Date().timeIntervalSince1970 * 1000)
        let shortUUID = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(8)).lowercased()
        return "\(prefix)-\(epochMs)-\(shortUUID).\(ext)"
    }

    private static func ensureStagingDirectory(_ dir: URL) -> Bool {
        let fm = FileManager.default
        do {
            try fm.createDirectory(
                at: dir,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
            return true
        } catch {
            return false
        }
    }
}
