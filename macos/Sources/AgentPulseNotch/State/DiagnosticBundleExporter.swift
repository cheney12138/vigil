import Foundation

// ============================================================================
// DiagnosticBundleExporter — 本地脱敏诊断包导出器（Privacy-First）
// ----------------------------------------------------------------------------
// 1. 仅在用户显式点击预览/导出时于本地扫描最近 N 分钟的运行追踪日志
//    （~/Library/Logs/Vigil 与兼容旧目录 ~/Library/Logs/AgentPulse）；
// 2. 确定性脱敏用户目录、Bearer/API Key/JWT 等凭据，以及命令/对话正文；
// 3. 绝不静默上传任何数据；由用户本地预览确认后自行保存或附到 GitHub Issue。
// ============================================================================

public struct DiagnosticBundlePreview: Equatable, Sendable, Identifiable {
    public var id: String { generatedAtISO }

    public let generatedAtISO: String
    public let windowMinutes: Int
    public let entryCount: Int
    public let redactedFieldCount: Int
    public let sourceFilesScanned: [String]
    public let redactedJSON: String
    public let issueBodySummary: String

    public init(
        generatedAtISO: String,
        windowMinutes: Int,
        entryCount: Int,
        redactedFieldCount: Int,
        sourceFilesScanned: [String],
        redactedJSON: String,
        issueBodySummary: String
    ) {
        self.generatedAtISO = generatedAtISO
        self.windowMinutes = windowMinutes
        self.entryCount = entryCount
        self.redactedFieldCount = redactedFieldCount
        self.sourceFilesScanned = sourceFilesScanned
        self.redactedJSON = redactedJSON
        self.issueBodySummary = issueBodySummary
    }
}

public enum DiagnosticBundleExporter {

    public static let defaultWindowMinutes = 20
    public static let defaultMaxEntries = 300
    public static let maxIssueSummaryLength = 1200

    private static let traceFileCandidates: [(filename: String, fallbackSource: String)] = [
        ("daemon-trace.jsonl", "daemon"),
        ("app-trace.jsonl", "app"),
        ("hook-trace.jsonl", "hook"),
    ]

    private static let sensitiveKeysLowercased: Set<String> = [
        "userprompt",
        "prompt",
        "content",
        "command",
        "rawcommand",
        "raw_command",
        "stdout",
        "stderr",
        "diff",
        "apikey",
        "api_key",
        "authorization",
        "cookie",
        "secret",
        "token",
        "password",
        "passwd",
        "resumeprompt",
        "steeringprompt",
        "waitingprompt",
    ]

    private static let tokenSecretPatterns: [NSRegularExpression] = {
        let patterns = [
            #"Bearer\s+[A-Za-z0-9._~+/=-]{8,}"#,
            #"\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b"#,
            #"\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}\b"#,
            #"\bAIza[0-9A-Za-z_-]{20,}\b"#,
            #"\bxox[baprs]-[0-9A-Za-z-]{10,}\b"#,
            #"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"#,
        ]
        return patterns.compactMap { try? NSRegularExpression(pattern: $0) }
    }()

    private static let usersPathRegex = try? NSRegularExpression(
        pattern: #"/Users/[^/\s"'`,;}{)\]]+"#
    )

    private static let keyValueSecretRegex = try? NSRegularExpression(
        pattern: #"(?i)\b(api[_-]?key|token|secret|password|passwd|authorization|cookie)\s*([=:])\s*([^\s"',;}{]{6,})"#
    )

    public static func defaultAppVersion() -> String {
        let shortVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if let shortVersion, !shortVersion.isEmpty {
            return "v\(shortVersion)"
        }
        return "v0.1.0"
    }

    public static func redactText(
        _ raw: String,
        homeDirectory: String = NSHomeDirectory()
    ) -> (text: String, redactionCount: Int) {
        guard !raw.isEmpty else {
            return (raw, 0)
        }

        var result = raw
        var redactionCount = 0

        // 1. Replace explicit homeDirectory prefix with `~`
        var normalizedHome = homeDirectory.trimmingCharacters(in: .whitespacesAndNewlines)
        while normalizedHome.count > 1 && normalizedHome.hasSuffix("/") {
            normalizedHome.removeLast()
        }
        if !normalizedHome.isEmpty && normalizedHome != "/" {
            let homeReplacements = replaceLiteral(&result, target: normalizedHome, replacement: "~")
            redactionCount += homeReplacements
        }

        // 2. Replace any `/Users/<username>` segment with `~`
        if let usersPathRegex {
            redactionCount += replaceRegex(
                &result,
                regex: usersPathRegex,
                replacement: "~"
            )
        }

        // 3. Redact known token / secret patterns
        for regex in tokenSecretPatterns {
            redactionCount += replaceRegex(
                &result,
                regex: regex,
                replacement: "[REDACTED]"
            )
        }

        // 4. Redact key=value / key: value secrets while preserving key & separator
        if let keyValueSecretRegex {
            let nsResult = result as NSString
            let fullRange = NSRange(location: 0, length: nsResult.length)
            let matches = keyValueSecretRegex.matches(in: result, range: fullRange)
            if !matches.isEmpty {
                let mutable = NSMutableString(string: result)
                for match in matches.reversed() {
                    guard match.numberOfRanges >= 4 else { continue }
                    let valueRange = match.range(at: 3)
                    guard valueRange.location != NSNotFound else { continue }
                    let valueStr = mutable.substring(with: valueRange)
                    if valueStr == "[REDACTED]" || valueStr == "[REDACTED_TEXT]" {
                        continue
                    }
                    mutable.replaceCharacters(in: valueRange, with: "[REDACTED]")
                    redactionCount += 1
                }
                result = mutable as String
            }
        }

        return (result, redactionCount)
    }

    public static func buildPreview(
        windowMinutes: Int = defaultWindowMinutes,
        maxEntries: Int = defaultMaxEntries,
        appVersion: String = defaultAppVersion(),
        daemonConnected: Bool = false,
        workspaceCount: Int = 0,
        sessionCount: Int = 0,
        logDirectories: [URL]? = nil,
        homeDirectory: String = NSHomeDirectory(),
        now: Date = Date(),
        fileManager: FileManager = .default
    ) -> DiagnosticBundlePreview {
        let effectiveWindowMinutes = max(1, windowMinutes)
        let effectiveMaxEntries = max(1, maxEntries)
        let nowMs = now.timeIntervalSince1970 * 1000.0
        let cutoffMs = nowMs - Double(effectiveWindowMinutes) * 60_000.0

        let dirsToScan: [URL]
        if let logDirectories {
            dirsToScan = logDirectories
        } else {
            let homeURL = URL(fileURLWithPath: homeDirectory, isDirectory: true)
            dirsToScan = [
                homeURL.appendingPathComponent("Library/Logs/Vigil", isDirectory: true),
                homeURL.appendingPathComponent("Library/Logs/AgentPulse", isDirectory: true),
            ]
        }

        var scannedFiles: [String] = []
        var seenFilePaths = Set<String>()
        var seenEntryKeys = Set<String>()
        var collected: [(tsMs: Double, payload: [String: Any])] = []

        for dirURL in dirsToScan {
            for candidate in traceFileCandidates {
                let fileURL = dirURL.appendingPathComponent(candidate.filename, isDirectory: false)
                let standardizedPath = fileURL.standardizedFileURL.path
                guard !seenFilePaths.contains(standardizedPath),
                      fileManager.fileExists(atPath: standardizedPath)
                else {
                    continue
                }
                seenFilePaths.insert(standardizedPath)
                scannedFiles.append(redactText(standardizedPath, homeDirectory: homeDirectory).text)

                guard let rawText = try? String(contentsOf: fileURL, encoding: .utf8) else {
                    continue
                }

                for line in rawText.split(whereSeparator: \.isNewline) {
                    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty,
                          let data = trimmed.data(using: .utf8),
                          let jsonObject = try? JSONSerialization.jsonObject(with: data),
                          var entry = jsonObject as? [String: Any],
                          let rawTs = (entry["ts"] as? NSNumber)?.doubleValue,
                          rawTs.isFinite,
                          let rawEvent = entry["event"] as? String,
                          !rawEvent.isEmpty
                    else {
                        continue
                    }

                    let tsMs = (rawTs > 0 && rawTs < 10_000_000_000) ? rawTs * 1000.0 : rawTs
                    guard tsMs >= cutoffMs && tsMs <= nowMs + 1.0 else {
                        continue
                    }

                    let rawSource = (entry["source"] as? String)?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    let source = (rawSource?.isEmpty == false) ? rawSource! : candidate.fallbackSource
                    if entry["source"] == nil {
                        entry["source"] = source
                    }

                    let pidKey: String
                    if let pidNum = entry["pid"] as? NSNumber {
                        pidKey = "\(pidNum.int64Value)"
                    } else {
                        pidKey = ""
                    }

                    let dedupeKey = "\(Int64(tsMs.rounded()))|\(source)|\(rawEvent)|\(pidKey)"
                    guard !seenEntryKeys.contains(dedupeKey) else {
                        continue
                    }
                    seenEntryKeys.insert(dedupeKey)
                    collected.append((tsMs: tsMs, payload: entry))
                }
            }
        }

        collected.sort { $0.tsMs < $1.tsMs }
        let boundedEntries = collected.count > effectiveMaxEntries
            ? Array(collected.suffix(effectiveMaxEntries))
            : collected

        var redactedFieldCount = 0
        let scrubbedEntries: [[String: Any]] = boundedEntries.map { item in
            scrubDictionary(
                item.payload,
                homeDirectory: homeDirectory,
                redactedFieldCount: &redactedFieldCount
            )
        }

        let generatedAtISO = now.ISO8601Format(
            Date.ISO8601FormatStyle(includingFractionalSeconds: false)
        )
        let macOSVersion = ProcessInfo.processInfo.operatingSystemVersionString
        let redactionNotice =
            "All home paths, tokens, secrets, commands, and conversation text have been redacted locally. Never auto-uploaded."

        let bundleObject: [String: Any] = [
            "schemaVersion": 1,
            "generatedAt": generatedAtISO,
            "appVersion": appVersion,
            "macOSVersion": macOSVersion,
            "daemonConnected": daemonConnected,
            "workspaceCount": workspaceCount,
            "sessionCount": sessionCount,
            "windowMinutes": effectiveWindowMinutes,
            "redactionNotice": redactionNotice,
            "sourceFilesScanned": scannedFiles,
            "traceEntries": scrubbedEntries,
        ]

        let redactedJSON: String
        if let jsonData = try? JSONSerialization.data(
            withJSONObject: bundleObject,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        ),
           let formatted = String(data: jsonData, encoding: .utf8)
        {
            redactedJSON = formatted
        } else {
            redactedJSON = "{}"
        }

        let issueBodySummary = buildIssueBodySummary(
            generatedAtISO: generatedAtISO,
            appVersion: appVersion,
            macOSVersion: macOSVersion,
            daemonConnected: daemonConnected,
            workspaceCount: workspaceCount,
            sessionCount: sessionCount,
            windowMinutes: effectiveWindowMinutes,
            entryCount: scrubbedEntries.count,
            redactedFieldCount: redactedFieldCount
        )

        return DiagnosticBundlePreview(
            generatedAtISO: generatedAtISO,
            windowMinutes: effectiveWindowMinutes,
            entryCount: scrubbedEntries.count,
            redactedFieldCount: redactedFieldCount,
            sourceFilesScanned: scannedFiles,
            redactedJSON: redactedJSON,
            issueBodySummary: issueBodySummary
        )
    }

    public static func saveBundle(
        _ preview: DiagnosticBundlePreview,
        to directory: URL? = nil,
        fileManager: FileManager = .default
    ) throws -> URL {
        let targetDir = directory
            ?? fileManager.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/Vigil/diagnostic-bundles", isDirectory: true)

        try fileManager.createDirectory(
            at: targetDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try? fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: targetDir.path)

        let timestampSlug = makeFilenameTimestamp(fromISO: preview.generatedAtISO)
        var candidateURL = targetDir.appendingPathComponent(
            "vigil-diagnostic-\(timestampSlug).json",
            isDirectory: false
        )
        var suffix = 1
        while fileManager.fileExists(atPath: candidateURL.path) {
            candidateURL = targetDir.appendingPathComponent(
                "vigil-diagnostic-\(timestampSlug)-\(suffix).json",
                isDirectory: false
            )
            suffix += 1
        }

        let data = Data(preview.redactedJSON.utf8)
        try data.write(to: candidateURL, options: [.atomic])
        try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: candidateURL.path)
        return candidateURL
    }

    public static func buildGitHubIssueURL(for preview: DiagnosticBundlePreview) -> URL {
        let datePrefix = String(preview.generatedAtISO.prefix(10))
        let title = "[Bug] 诊断反馈（\(datePrefix)）"

        var components = URLComponents(string: "https://github.com/cheney12138/vigil/issues/new")!
        components.queryItems = [
            URLQueryItem(name: "title", value: title),
            URLQueryItem(name: "body", value: preview.issueBodySummary),
        ]
        return components.url ?? URL(string: "https://github.com/cheney12138/vigil/issues/new")!
    }

    // MARK: - Private Helpers

    private static func scrubDictionary(
        _ dict: [String: Any],
        homeDirectory: String,
        redactedFieldCount: inout Int
    ) -> [String: Any] {
        var output: [String: Any] = [:]
        output.reserveCapacity(dict.count)

        for (key, value) in dict {
            if sensitiveKeysLowercased.contains(key.lowercased()) {
                output[key] = "[REDACTED_TEXT]"
                redactedFieldCount += 1
                continue
            }

            output[key] = scrubValue(
                value,
                homeDirectory: homeDirectory,
                redactedFieldCount: &redactedFieldCount
            )
        }

        return output
    }

    private static func scrubValue(
        _ value: Any,
        homeDirectory: String,
        redactedFieldCount: inout Int
    ) -> Any {
        if let str = value as? String {
            let redacted = redactText(str, homeDirectory: homeDirectory)
            redactedFieldCount += redacted.redactionCount
            return clipString(redacted.text, limit: 200)
        }
        if let nestedDict = value as? [String: Any] {
            return scrubDictionary(
                nestedDict,
                homeDirectory: homeDirectory,
                redactedFieldCount: &redactedFieldCount
            )
        }
        if let array = value as? [Any] {
            return array.map {
                scrubValue($0, homeDirectory: homeDirectory, redactedFieldCount: &redactedFieldCount)
            }
        }
        return value
    }

    private static func clipString(_ value: String, limit: Int) -> String {
        guard value.count > limit else { return value }
        return String(value.prefix(limit)) + "…"
    }

    private static func replaceLiteral(
        _ text: inout String,
        target: String,
        replacement: String
    ) -> Int {
        guard !target.isEmpty else { return 0 }
        var count = 0
        var searchStart = text.startIndex
        while let range = text.range(of: target, range: searchStart..<text.endIndex) {
            text.replaceSubrange(range, with: replacement)
            count += 1
            let nextOffset = text.distance(from: text.startIndex, to: range.lowerBound) + replacement.count
            if nextOffset >= text.count {
                break
            }
            searchStart = text.index(text.startIndex, offsetBy: nextOffset)
        }
        return count
    }

    private static func replaceRegex(
        _ text: inout String,
        regex: NSRegularExpression,
        replacement: String
    ) -> Int {
        let nsText = text as NSString
        let range = NSRange(location: 0, length: nsText.length)
        let matches = regex.matches(in: text, range: range)
        guard !matches.isEmpty else { return 0 }

        let mutable = NSMutableString(string: text)
        for match in matches.reversed() {
            mutable.replaceCharacters(in: match.range, with: replacement)
        }
        text = mutable as String
        return matches.count
    }

    private static func buildIssueBodySummary(
        generatedAtISO: String,
        appVersion: String,
        macOSVersion: String,
        daemonConnected: Bool,
        workspaceCount: Int,
        sessionCount: Int,
        windowMinutes: Int,
        entryCount: Int,
        redactedFieldCount: Int
    ) -> String {
        let raw = """
        ### 环境与诊断摘要
        - **Vigil 版本**：\(appVersion)
        - **macOS**：\(macOSVersion)
        - **Daemon 状态**：\(daemonConnected ? "已连接" : "未连接")
        - **工作区 / 活跃会话**：\(workspaceCount) / \(sessionCount)
        - **诊断时间窗**：最近 \(windowMinutes) 分钟（\(entryCount) 条追踪事件，已脱敏 \(redactedFieldCount) 处）
        - **生成时间**：\(generatedAtISO)

        ### 问题描述
        <!-- 请简述遇到的问题与复现步骤 -->

        ### 本地脱敏诊断包
        > 请将本机保存的 `vigil-diagnostic-*.json` 文件拖拽到此处上传（已自动脱敏路径、密钥与对话正文，绝不自动上传）。
        """
        if raw.count <= maxIssueSummaryLength {
            return raw
        }
        return String(raw.prefix(maxIssueSummaryLength - 1)) + "…"
    }

    private static func makeFilenameTimestamp(fromISO iso: String) -> String {
        let isoParser = ISO8601DateFormatter()
        let date = isoParser.date(from: iso) ?? Date()
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter.string(from: date)
    }
}
