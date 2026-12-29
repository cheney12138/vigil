import AppKit
import Foundation
import XCTest

@testable import AgentPulseNotch

final class CommentImageAttachmentTests: XCTestCase {

    // MARK: - Helpers

    private func makeTempDir(name: String = UUID().uuidString) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-comment-attach-test-\(name)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: dir)
        }
        return dir
    }

    private func makeSamplePngAndTiffData(width: Int = 8, height: Int = 8) throws -> (png: Data, tiff: Data) {
        let rep = try XCTUnwrap(
            NSBitmapImageRep(
                bitmapDataPlanes: nil,
                pixelsWide: width,
                pixelsHigh: height,
                bitsPerSample: 8,
                samplesPerPixel: 4,
                hasAlpha: true,
                isPlanar: false,
                colorSpaceName: .deviceRGB,
                bytesPerRow: 0,
                bitsPerPixel: 0
            )
        )
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSColor.systemBlue.setFill()
        NSBezierPath(rect: NSRect(x: 0, y: 0, width: width, height: height)).fill()
        NSGraphicsContext.restoreGraphicsState()

        let pngData = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
        let tiffData = try XCTUnwrap(rep.tiffRepresentation)
        return (pngData, tiffData)
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "CommentImageAttachmentTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func encodeToJsonObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    private final class SentRawJsonRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func snapshot() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return lines
        }

        func last() -> String? {
            lock.lock()
            defer { lock.unlock() }
            return lines.last
        }
    }

    // MARK: - 1. Pasteboard Extraction Tests

    func testPastePngDataStagesManagedPngFileWith0700Dir() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)
        let (pngData, _) = try makeSamplePngAndTiffData()

        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        pasteboard.clearContents()
        XCTAssertTrue(pasteboard.setData(pngData, forType: .png))

        let attachment = try XCTUnwrap(
            CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir)
        )
        XCTAssertTrue(attachment.isManagedTempFile)
        XCTAssertTrue(attachment.fileName.hasPrefix("paste-"))
        XCTAssertTrue(attachment.fileName.hasSuffix(".png"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: attachment.filePath))
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: attachment.filePath)), pngData)

        let attrs = try FileManager.default.attributesOfItem(atPath: stagingDir.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(perms, 0o700)
    }

    func testPasteTiffDataConvertsToPngAndStages() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)
        let (_, tiffData) = try makeSamplePngAndTiffData()

        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        pasteboard.clearContents()
        XCTAssertTrue(pasteboard.setData(tiffData, forType: .tiff))

        let attachment = try XCTUnwrap(
            CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir)
        )
        XCTAssertTrue(attachment.isManagedTempFile)
        XCTAssertTrue(attachment.filePath.hasSuffix(".png"))

        let stagedData = try Data(contentsOf: URL(fileURLWithPath: attachment.filePath))
        XCTAssertEqual(Array(stagedData.prefix(4)), [0x89, 0x50, 0x4E, 0x47]) // PNG magic header
    }

    func testPasteImageFileUrlCopiesToStagingDirAndSurvivesSourceDeletion() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)
        let (pngData, _) = try makeSamplePngAndTiffData()
        let sourceURL = root.appendingPathComponent("screenshot.png")
        try pngData.write(to: sourceURL)

        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        pasteboard.clearContents()
        XCTAssertTrue(pasteboard.writeObjects([sourceURL as NSURL]))

        let attachment = try XCTUnwrap(
            CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir)
        )
        XCTAssertTrue(attachment.isManagedTempFile)
        XCTAssertNotEqual(
            URL(fileURLWithPath: attachment.filePath).resolvingSymlinksInPath().path,
            sourceURL.resolvingSymlinksInPath().path
        )

        // 模拟截图工具随后删除源临时文件
        try FileManager.default.removeItem(at: sourceURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: attachment.filePath))
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: attachment.filePath)), pngData)
    }

    func testPlainTextClipboardNeverSwallowedReturnsNil() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)
        let (_, tiffData) = try makeSamplePngAndTiffData()

        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }

        // 纯文本剪贴板
        pasteboard.clearContents()
        pasteboard.setString("请补充边界测试并重跑", forType: .string)
        XCTAssertNil(CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir))

        // 同时包含非空文本与 TIFF（如富文本/代码复制附带图标），不拦截文本粘贴
        pasteboard.clearContents()
        pasteboard.setString("const x = 1;", forType: .string)
        pasteboard.setData(tiffData, forType: .tiff)
        XCTAssertNil(CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir))

        // 空字符串 + PNG（部分截图工具写入空占位 string）仍正常识别为图片
        let (pngData, _) = try makeSamplePngAndTiffData()
        pasteboard.clearContents()
        pasteboard.setString("", forType: .string)
        pasteboard.setData(pngData, forType: .png)
        XCTAssertNotNil(CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir))

        // 伴生单行图片文件名或图片链接 + PNG（如浏览器右键拷贝图片 / 截图工具附带文件名）应识别为图片
        pasteboard.clearContents()
        pasteboard.setString("Screenshot 2026-12-16.png", forType: .string)
        pasteboard.setData(pngData, forType: .png)
        XCTAssertNotNil(CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir))

        // 显式点击图片按钮（preferImageWhenMixed: true）即使存在普通伴生文本也可强制贴出图片
        pasteboard.clearContents()
        pasteboard.setString("const x = 1;", forType: .string)
        pasteboard.setData(pngData, forType: .png)
        XCTAssertNil(CommentImageAttachmentStore.pasteImageFromPasteboard(pasteboard, stagingDir: stagingDir))
        XCTAssertNotNil(
            CommentImageAttachmentStore.pasteImageFromPasteboard(
                pasteboard,
                stagingDir: stagingDir,
                preferImageWhenMixed: true
            )
        )
    }

    // MARK: - 2. Local File Staging, Limits & Cleanup Safety

    func testStageLocalImageFileValidatesExtensionAndSizeLimit() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)
        let (pngData, _) = try makeSamplePngAndTiffData()

        let validURL = root.appendingPathComponent("diagram.jpg")
        try pngData.write(to: validURL)
        let staged = try XCTUnwrap(CommentImageAttachmentStore.stageLocalImageFile(validURL, stagingDir: stagingDir))
        XCTAssertTrue(staged.isManagedTempFile)
        XCTAssertEqual(staged.fileName, "diagram.jpg")
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged.filePath))

        let txtURL = root.appendingPathComponent("notes.txt")
        try Data("not an image".utf8).write(to: txtURL)
        XCTAssertNil(CommentImageAttachmentStore.stageLocalImageFile(txtURL, stagingDir: stagingDir))

        let oversizedURL = root.appendingPathComponent("huge.png")
        let overLimitSize = UInt64(CommentImageAttachmentStore.maxFileSizeBytes + 1)
        FileManager.default.createFile(atPath: oversizedURL.path, contents: nil)
        let handle = try FileHandle(forWritingTo: oversizedURL)
        try handle.truncate(atOffset: overLimitSize)
        try handle.close()
        XCTAssertNil(CommentImageAttachmentStore.stageLocalImageFile(oversizedURL, stagingDir: stagingDir))
    }

    func testRemoveManagedTempFileOnlyDeletesManagedFilesInsideStagingDir() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)
        let (pngData, _) = try makeSamplePngAndTiffData()

        // 1. 托管目录内且 isManagedTempFile == true -> 应删除
        let sourceURL = root.appendingPathComponent("source.png")
        try pngData.write(to: sourceURL)
        let managed = try XCTUnwrap(CommentImageAttachmentStore.stageLocalImageFile(sourceURL, stagingDir: stagingDir))
        XCTAssertTrue(FileManager.default.fileExists(atPath: managed.filePath))
        CommentImageAttachmentStore.removeManagedTempFile(managed, stagingDir: stagingDir)
        XCTAssertFalse(FileManager.default.fileExists(atPath: managed.filePath))
        // 源外部文件毫发无损
        XCTAssertTrue(FileManager.default.fileExists(atPath: sourceURL.path))

        // 2. 外部路径即使错误标记 isManagedTempFile == true -> 绝不删除
        let externalMarkedManaged = CommentImageAttachment(
            filePath: sourceURL.path,
            fileName: "source.png",
            isManagedTempFile: true
        )
        CommentImageAttachmentStore.removeManagedTempFile(externalMarkedManaged, stagingDir: stagingDir)
        XCTAssertTrue(FileManager.default.fileExists(atPath: sourceURL.path))

        // 3. 即使路径在托管目录内但 isManagedTempFile == false -> 绝不删除
        let insideButUnmanagedURL = stagingDir.appendingPathComponent("keep.png")
        try pngData.write(to: insideButUnmanagedURL)
        let unmanaged = CommentImageAttachment(
            filePath: insideButUnmanagedURL.path,
            fileName: "keep.png",
            isManagedTempFile: false
        )
        CommentImageAttachmentStore.removeManagedTempFile(unmanaged, stagingDir: stagingDir)
        XCTAssertTrue(FileManager.default.fileExists(atPath: insideButUnmanagedURL.path))
    }

    // MARK: - 3. IPC Encoding & PulseStore Attachment Pass-Through

    func testOrchestratorPostCommentJsonEncodingWithAndWithoutAttachments() throws {
        let withoutAttachments = try encodeToJsonObject(
            .orchestratorPostComment(
                requestId: "req-plain",
                provider: "multica",
                issueId: "issue-1",
                cwd: "/tmp/repo",
                content: "纯文本评论"
            )
        )
        XCTAssertNil(withoutAttachments["attachments"])

        let emptyAttachments = try encodeToJsonObject(
            .orchestratorPostComment(
                requestId: "req-empty-arr",
                provider: "multica",
                issueId: "issue-1",
                cwd: "/tmp/repo",
                content: "空附件列表不编码",
                attachments: []
            )
        )
        XCTAssertNil(emptyAttachments["attachments"])

        let withAttachments = try encodeToJsonObject(
            .orchestratorPostComment(
                requestId: "req-img",
                provider: "multica",
                issueId: "issue-2",
                cwd: "/tmp/repo",
                content: "",
                attachments: ["/tmp/a.png", "/tmp/b.png"]
            )
        )
        XCTAssertEqual(withAttachments["type"] as? String, "orchestrator_post_comment")
        XCTAssertEqual(withAttachments["content"] as? String, "")
        XCTAssertEqual(withAttachments["attachments"] as? [String], ["/tmp/a.png", "/tmp/b.png"])
    }

    @MainActor
    func testPulseStorePostOrchestratorCommentSupportsImageOnlyAndCapsAt8() throws {
        XCTAssertEqual(CommentImageAttachmentStore.maxAttachments, 8)

        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-attach-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        // 1. 空正文 + 空附件 -> 拒绝发送
        store.postOrchestratorComment(
            provider: "multica",
            issueId: "issue-1",
            cwd: "/tmp/repo-empty",
            content: "   ",
            attachments: []
        )
        XCTAssertTrue(recorder.snapshot().isEmpty)

        // 2. 纯图评论（空正文 + 非空附件）且超过 8 张 -> 允许发送并截断到 8 张
        let tenPaths = (1...10).map { "/tmp/img-\($0).png" }
        store.postOrchestratorComment(
            provider: "multica",
            issueId: "issue-8",
            cwd: "/tmp/repo-img",
            content: "  ",
            attachments: tenPaths
        )
        let sentObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(sentObj["type"] as? String, "orchestrator_post_comment")
        XCTAssertEqual(sentObj["content"] as? String, "")
        let sentAttachments = try XCTUnwrap(sentObj["attachments"] as? [String])
        XCTAssertEqual(sentAttachments.count, 8)
        XCTAssertEqual(sentAttachments, Array(tenPaths.prefix(8)))
    }

    func testHeadlessSteerEnqueueJsonEncodingWithAndWithoutAttachments() throws {
        let withoutAttachments = try encodeToJsonObject(
            .headlessSteerEnqueue(
                requestId: "steer-plain",
                cwd: "/tmp/repo",
                sessionId: "sess-1",
                mode: .softInject,
                message: "先跑单测"
            )
        )
        XCTAssertEqual(withoutAttachments["type"] as? String, "headless_steer_enqueue")
        XCTAssertEqual(withoutAttachments["message"] as? String, "先跑单测")
        XCTAssertNil(withoutAttachments["attachments"])

        let emptyAttachments = try encodeToJsonObject(
            .headlessSteerEnqueue(
                requestId: "steer-empty-arr",
                cwd: "/tmp/repo",
                sessionId: "sess-1",
                mode: .softInject,
                message: "空附件列表不编码",
                attachments: []
            )
        )
        XCTAssertNil(emptyAttachments["attachments"])

        let withAttachments = try encodeToJsonObject(
            .headlessSteerEnqueue(
                requestId: "steer-img",
                cwd: "/tmp/repo",
                sessionId: "sess-2",
                mode: .softInject,
                message: "（见附图）",
                attachments: ["/tmp/steer-1.png", "/tmp/steer-2.png"]
            )
        )
        XCTAssertEqual(withAttachments["type"] as? String, "headless_steer_enqueue")
        XCTAssertEqual(withAttachments["sessionId"] as? String, "sess-2")
        XCTAssertEqual(withAttachments["mode"] as? String, "soft_inject")
        XCTAssertEqual(withAttachments["message"] as? String, "（见附图）")
        XCTAssertEqual(withAttachments["attachments"] as? [String], ["/tmp/steer-1.png", "/tmp/steer-2.png"])
    }

    @MainActor
    func testPulseStoreEnqueueHeadlessSteeringSupportsImageOnlyCapsAt8AndFormatsToast() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-steer-attach-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let cwd = "/tmp/repo-steer-img"

        // 1. 空消息 + 空附件 -> 拒绝发送
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-empty",
            mode: .softInject,
            message: "   ",
            attachments: []
        )
        XCTAssertTrue(recorder.snapshot().isEmpty)

        // 2. 纯图排队（空消息 + 1 张图片）-> 自动补「（见附图）」，乐观提示与回执友好展示「已排队 1 张图片」
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-one",
            mode: .softInject,
            message: "   ",
            attachments: ["/tmp/only-one.png"]
        )
        XCTAssertEqual(store.toastMessage, "已排队 1 张图片")
        let oneObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(oneObj["type"] as? String, "headless_steer_enqueue")
        XCTAssertEqual(oneObj["message"] as? String, "（见附图）")
        XCTAssertEqual(oneObj["attachments"] as? [String], ["/tmp/only-one.png"])

        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: try XCTUnwrap(oneObj["requestId"] as? String),
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "已排队实时纠偏",
                    ts: 1_759_260_100_000
                )
            )
        )
        XCTAssertEqual(store.toastMessage, "已排队 1 张图片")

        // 3. 超过 8 张图片 -> 截断到 8 张；带文带图 -> 回执附带图片数量提示
        let tenPaths = (1...10).map { "/tmp/steer-\($0).png" }
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-many",
            mode: .softInject,
            message: "按截图调整对齐",
            attachments: tenPaths
        )
        XCTAssertEqual(store.toastMessage, "已排队（含 8 张图片）")
        let manyObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(manyObj["message"] as? String, "按截图调整对齐")
        let sentAttachments = try XCTUnwrap(manyObj["attachments"] as? [String])
        XCTAssertEqual(sentAttachments.count, 8)
        XCTAssertEqual(sentAttachments, Array(tenPaths.prefix(8)))

        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: try XCTUnwrap(manyObj["requestId"] as? String),
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "已排队实时纠偏",
                    ts: 1_759_260_101_000
                )
            )
        )
        XCTAssertEqual(store.toastMessage, "已排队实时纠偏（含 8 张图片）")
    }

    // MARK: - 4. Arbitrary Local File Reference & UI Contract

    func testStageLocalAttachmentFileSupportsRegularFilesAndPreservesOriginal() throws {
        let root = try makeTempDir()
        let stagingDir = root.appendingPathComponent("comment-attachments", isDirectory: true)

        // 1. 图片文件仍拷贝到托管目录且 isManagedTempFile == true
        let (pngData, _) = try makeSamplePngAndTiffData()
        let imageURL = root.appendingPathComponent("shot.png")
        try pngData.write(to: imageURL)
        let stagedImage = try XCTUnwrap(
            CommentImageAttachmentStore.stageLocalAttachmentFile(imageURL, stagingDir: stagingDir)
        )
        XCTAssertTrue(stagedImage.isManagedTempFile)
        XCTAssertTrue(stagedImage.isImage)
        XCTAssertEqual(stagedImage.fileName, "shot.png")
        XCTAssertNotEqual(
            URL(fileURLWithPath: stagedImage.filePath).resolvingSymlinksInPath().path,
            imageURL.resolvingSymlinksInPath().path
        )

        // 2. 非图片常规文件（.swift / .md / .pdf）保留原路径且 isManagedTempFile == false
        let sampleFiles: [(String, Data)] = [
            ("AppDelegate.swift", Data("import AppKit\n".utf8)),
            ("README.md", Data("# Notes\n".utf8)),
            ("spec.pdf", Data("%PDF-1.4\n".utf8)),
        ]
        for (name, data) in sampleFiles {
            let fileURL = root.appendingPathComponent(name)
            try data.write(to: fileURL)
            let attached = try XCTUnwrap(
                CommentImageAttachmentStore.stageLocalAttachmentFile(fileURL, stagingDir: stagingDir)
            )
            XCTAssertFalse(attached.isManagedTempFile)
            XCTAssertFalse(attached.isImage)
            XCTAssertEqual(attached.fileName, name)
            XCTAssertEqual(
                attached.filePath,
                fileURL.standardizedFileURL.resolvingSymlinksInPath().path
            )
            XCTAssertNil(CommentImageAttachmentStore.loadThumbnail(at: attached.filePath))

            // 清理托管临时文件时绝不误删用户原文件
            CommentImageAttachmentStore.removeManagedTempFile(attached, stagingDir: stagingDir)
            XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))
        }

        // 3. 空文件、目录、超 20 MB 文件均返回 nil
        let emptyURL = root.appendingPathComponent("empty.md")
        FileManager.default.createFile(atPath: emptyURL.path, contents: Data())
        XCTAssertNil(CommentImageAttachmentStore.stageLocalAttachmentFile(emptyURL, stagingDir: stagingDir))

        let dirURL = root.appendingPathComponent("subdir", isDirectory: true)
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
        XCTAssertNil(CommentImageAttachmentStore.stageLocalAttachmentFile(dirURL, stagingDir: stagingDir))

        let symlinkDirURL = root.appendingPathComponent("subdir-link")
        try FileManager.default.createSymbolicLink(at: symlinkDirURL, withDestinationURL: dirURL)
        XCTAssertNil(CommentImageAttachmentStore.stageLocalAttachmentFile(symlinkDirURL, stagingDir: stagingDir))

        let oversizedURL = root.appendingPathComponent("huge.log")
        let overLimitSize = UInt64(CommentImageAttachmentStore.maxFileSizeBytes + 1)
        FileManager.default.createFile(atPath: oversizedURL.path, contents: nil)
        let handle = try FileHandle(forWritingTo: oversizedURL)
        try handle.truncate(atOffset: overLimitSize)
        try handle.close()
        XCTAssertNil(CommentImageAttachmentStore.stageLocalAttachmentFile(oversizedURL, stagingDir: stagingDir))
    }

    @MainActor
    func testPulseStoreEnqueueHeadlessSteeringFormatsNonImageAttachmentToast() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-steer-file-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        let cwd = "/tmp/repo-steer-file"

        // 1. 仅非图片附件 -> 自动补「（见附件）」并使用「个附件」文案
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-file-only",
            mode: .softInject,
            message: "  ",
            attachments: ["/tmp/report.pdf"]
        )
        XCTAssertEqual(store.toastMessage, "已排队 1 个附件")
        let fileObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(fileObj["message"] as? String, "（见附件）")
        XCTAssertEqual(fileObj["attachments"] as? [String], ["/tmp/report.pdf"])

        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: try XCTUnwrap(fileObj["requestId"] as? String),
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "已排队实时纠偏",
                    ts: 1_759_260_200_000
                )
            )
        )
        XCTAssertEqual(store.toastMessage, "已排队 1 个附件")

        // 2. 带文字 + 混合附件 -> 使用「个附件」文案
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-mixed",
            mode: .softInject,
            message: "对比日志与截图",
            attachments: ["/tmp/shot.png", "/tmp/error.log"]
        )
        XCTAssertEqual(store.toastMessage, "已排队（含 2 个附件）")
        let mixedObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(mixedObj["message"] as? String, "对比日志与截图")
        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: try XCTUnwrap(mixedObj["requestId"] as? String),
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "已排队实时纠偏",
                    ts: 1_759_260_201_000
                )
            )
        )
        XCTAssertEqual(store.toastMessage, "已排队实时纠偏（含 2 个附件）")
    }

    func testWaveCardViewUsesPaperclipAndAllowsAnyLocalFile() throws {
        let waveCardURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Sources/AgentPulseNotch/Views/WaveCardView.swift")
        let source = try String(contentsOf: waveCardURL, encoding: .utf8)

        XCTAssertTrue(source.contains("Image(systemName: \"paperclip\")"))
        XCTAssertFalse(source.contains("photo.badge.plus"))
        XCTAssertFalse(source.contains("panel.allowedContentTypes = [.image]"))
        XCTAssertTrue(source.contains("CommentImageAttachmentStore.stageLocalAttachmentFile(url)"))
    }
}
