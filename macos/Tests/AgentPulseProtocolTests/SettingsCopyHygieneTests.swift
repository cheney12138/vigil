import Foundation
import XCTest

@testable import AgentPulseNotch

final class SettingsCopyHygieneTests: XCTestCase {
    private static let bannedJargonTerms: [String] = [
        "经验资产库",
        "经验沉淀",
        "运行与守护",
        "上下文消融",
        "消融体检",
        "硬门禁",
        "命令硬门禁",
        "僵尸",
        "解除软链",
        "过闸明细",
        "过闸轨迹",
        "捞回候选",
        "历史零散捕捉",
        "破戒",
        "递纸条",
        "外部注入",
        "无痕撤回",
        "旧版围栏",
        "围栏区间",
        "必检契约",
        "人话说明",
        "前台退让",
        "台前退让",
        "耗能解剖",
        "高耗拐点",
        "轻量微展",
        "微展停留",
        "长波次",
        "工作波次",
        "崩溃自拉起",
        "自动旁路诊断",
        "语义精判",
        "热生效",
        "免疫护栏",
        "影子观察",
        "软拦截",
        "自动止血",
        "删废话",
        "轨迹体检",
        "安全护栏",
        "命令护栏",
        "防浪费护栏",
        "小活护栏",
        "小活直改",
        "小活拉长",
        "仅当前项目",
    ]

    private func settingsViewsDirectoryURL() throws -> URL {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let settingsDir = packageRoot
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings", isDirectory: true)
        var isDirectory: ObjCBool = false
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: settingsDir.path, isDirectory: &isDirectory) && isDirectory.boolValue,
            "Settings views directory not found at \(settingsDir.path)"
        )
        return settingsDir
    }

    func testTopLevelSettingsTabTitlesAndBrandSloganPreserved() throws {
        XCTAssertEqual(
            SettingsTab.configTabs,
            [.islandScreen, .rulesAndAudit, .toolsAndRuntime]
        )
        XCTAssertEqual(
            SettingsTab.observeTabs,
            [.savingsAndCleanup]
        )
        XCTAssertEqual(
            SettingsTab.primaryTabs,
            [.islandScreen, .rulesAndAudit, .toolsAndRuntime, .savingsAndCleanup]
        )
        XCTAssertEqual(SettingsTab.islandScreen.title, "灵动岛与提醒")
        XCTAssertEqual(SettingsTab.rulesAndAudit.title, "防误操作与规则")
        XCTAssertEqual(SettingsTab.toolsAndRuntime.title, "AI 工具与运行策略")
        XCTAssertEqual(SettingsTab.savingsAndCleanup.title, "审计与成效中心")
        XCTAssertEqual(SettingsTab.about.title, "系统与关于")

        let settingsViewURL = try settingsViewsDirectoryURL()
            .appendingPathComponent("SettingsView.swift")
        let settingsSource = try String(contentsOf: settingsViewURL, encoding: .utf8)
        XCTAssertFalse(
            settingsSource.contains("historyNavigationBar"),
            "SettingsView.swift 必须彻底移除顶部历史导航栏"
        )
        XCTAssertFalse(
            settingsSource.contains("backStack"),
            "SettingsView.swift 必须移除 backStack 历史状态"
        )

        let schematicsURL = try settingsViewsDirectoryURL()
            .appendingPathComponent("SettingsSchematics.swift")
        let schematicsSource = try String(contentsOf: schematicsURL, encoding: .utf8)
        XCTAssertTrue(
            schematicsSource.contains("Agent 心电监护仪"),
            "Brand slogan 'Agent 心电监护仪' must be preserved in SettingsSchematics.swift"
        )
        XCTAssertTrue(
            schematicsSource.contains("VigilAboutBrandHeroCard"),
            "Brand hero card 'VigilAboutBrandHeroCard' must be preserved in SettingsSchematics.swift"
        )
    }

    func testAllSettingsViewsRejectBannedJargonInUserFacingStrings() throws {
        let settingsDir = try settingsViewsDirectoryURL()
        let enumerator = FileManager.default.enumerator(
            at: settingsDir,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        )

        var swiftFiles: [URL] = []
        while let fileURL = enumerator?.nextObject() as? URL {
            if fileURL.pathExtension == "swift" {
                swiftFiles.append(fileURL)
            }
        }
        swiftFiles.sort { $0.path < $1.path }

        XCTAssertGreaterThanOrEqual(
            swiftFiles.count,
            18,
            "Expected at least 18 Swift files under Views/Settings, found \(swiftFiles.count)"
        )

        var violations: [String] = []
        for fileURL in swiftFiles {
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            let extractedStrings = Self.extractStringLiteralsExcludingComments(from: source)
            for entry in extractedStrings {
                if entry.precedingContext.contains("accessibilityIdentifier(") {
                    continue
                }
                for banned in Self.bannedJargonTerms where entry.text.contains(banned) {
                    violations.append("\(fileURL.lastPathComponent):\(entry.line): found banned term \"\(banned)\" in \"\(entry.text)\"")
                }
            }
        }

        XCTAssertTrue(
            violations.isEmpty,
            "Found banned jargon in Settings user-facing string literals:\n" + violations.joined(separator: "\n")
        )
    }

    // MARK: - Swift String Literal Scanner

    private struct ExtractedString {
        let line: Int
        let text: String
        let precedingContext: String
    }

    private static func extractStringLiteralsExcludingComments(from source: String) -> [ExtractedString] {
        var scanner = SwiftStringScanner(source: source)
        scanner.scanCode(untilCloseParen: false)
        return scanner.results
    }

    private struct SwiftStringScanner {
        private let scalars: [UnicodeScalar]
        private var index = 0
        private var line = 1
        private var recentCode = ""
        var results: [ExtractedString] = []

        init(source: String) {
            self.scalars = Array(source.unicodeScalars)
        }

        private mutating func appendRecent(_ scalar: UnicodeScalar) {
            recentCode.unicodeScalars.append(scalar)
            if recentCode.count > 48 {
                recentCode.removeFirst(recentCode.count - 48)
            }
        }

        private func hasPrefix(_ scalar: UnicodeScalar, count: Int, at startIndex: Int) -> Bool {
            guard count > 0, startIndex + count <= scalars.count else { return count == 0 }
            for offset in 0..<count where scalars[startIndex + offset] != scalar {
                return false
            }
            return true
        }

        mutating func scanCode(untilCloseParen: Bool) {
            var parenDepth = untilCloseParen ? 1 : 0
            while index < scalars.count {
                let ch = scalars[index]

                if ch == "\n" {
                    line += 1
                    appendRecent(ch)
                    index += 1
                    continue
                }

                // Single-line comment // ...
                if ch == "/", index + 1 < scalars.count, scalars[index + 1] == "/" {
                    index += 2
                    while index < scalars.count && scalars[index] != "\n" {
                        index += 1
                    }
                    continue
                }

                // Block comment /* ... */ (supports Swift nesting)
                if ch == "/", index + 1 < scalars.count, scalars[index + 1] == "*" {
                    index += 2
                    var depth = 1
                    while index < scalars.count && depth > 0 {
                        if scalars[index] == "\n" {
                            line += 1
                            index += 1
                        } else if scalars[index] == "/", index + 1 < scalars.count, scalars[index + 1] == "*" {
                            depth += 1
                            index += 2
                        } else if scalars[index] == "*", index + 1 < scalars.count, scalars[index + 1] == "/" {
                            depth -= 1
                            index += 2
                        } else {
                            index += 1
                        }
                    }
                    continue
                }

                // Raw string literal #*"..."#* or #*"""..."""#*
                if ch == "#" {
                    var hashCount = 0
                    while index + hashCount < scalars.count && scalars[index + hashCount] == "#" {
                        hashCount += 1
                    }
                    if index + hashCount < scalars.count && scalars[index + hashCount] == "\"" {
                        index += hashCount
                        scanStringLiteral(hashCount: hashCount)
                        continue
                    }
                }

                // Standard string literal "..." or """..."""
                if ch == "\"" {
                    scanStringLiteral(hashCount: 0)
                    continue
                }

                if untilCloseParen {
                    if ch == "(" {
                        parenDepth += 1
                    } else if ch == ")" {
                        parenDepth -= 1
                        if parenDepth == 0 {
                            appendRecent(ch)
                            index += 1
                            return
                        }
                    }
                }

                appendRecent(ch)
                index += 1
            }
        }

        private mutating func scanStringLiteral(hashCount: Int) {
            let startLine = line
            let context = recentCode
            let isMultiline = hasPrefix("\"", count: 3, at: index)
            index += isMultiline ? 3 : 1
            var literal = ""

            while index < scalars.count {
                let ch = scalars[index]

                if isMultiline {
                    if hasPrefix("\"", count: 3, at: index) && hasPrefix("#", count: hashCount, at: index + 3) {
                        index += 3 + hashCount
                        break
                    }
                } else {
                    if ch == "\n" {
                        break
                    }
                    if ch == "\"" && hasPrefix("#", count: hashCount, at: index + 1) {
                        index += 1 + hashCount
                        break
                    }
                }

                // Escape sequence / interpolation: \<hashCount#>( ... ) or \<hashCount#><scalar>
                if ch == "\\", hasPrefix("#", count: hashCount, at: index + 1) {
                    let afterHashes = index + 1 + hashCount
                    if afterHashes < scalars.count && scalars[afterHashes] == "(" {
                        index = afterHashes + 1
                        literal.append("\\(")
                        scanCode(untilCloseParen: true)
                        literal.append(")")
                        continue
                    }
                    if afterHashes < scalars.count {
                        literal.unicodeScalars.append(ch)
                        literal.unicodeScalars.append(scalars[afterHashes])
                        if scalars[afterHashes] == "\n" {
                            line += 1
                        }
                        index = afterHashes + 1
                        continue
                    }
                }

                if ch == "\n" {
                    line += 1
                }
                literal.unicodeScalars.append(ch)
                index += 1
            }

            results.append(ExtractedString(line: startLine, text: literal, precedingContext: context))
            recentCode = ""
        }
    }
}
