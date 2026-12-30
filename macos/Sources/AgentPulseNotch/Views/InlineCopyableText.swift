import AppKit
import Foundation
import SwiftUI

enum InlineCopyableTextBuilder {
    static let copyScheme = "vigil-copy"

    struct TokenMatch: Equatable {
        let range: Range<String.Index>
        let displayText: String
        let copyValue: String
        let isExternalURL: Bool
    }

    private static let trailingURLPunctuation: Set<Character> = [
        ".", ",", ";", ")", "]", "。", "，", "；", "”", "」", "》"
    ]

    private static let trailingBranchPunctuation: Set<Character> = [
        ".", ",", "/"
    ]

    private static let urlRegex = try! NSRegularExpression(
        pattern: "https?://[^\\s\u{3000}\"'<>`。，；”」》]+"
    )

    private static let backtickRegex = try! NSRegularExpression(
        pattern: "`[^`\\r\\n]{2,80}`"
    )

    private static let branchRegex = try! NSRegularExpression(
        pattern: "(?<![A-Za-z0-9_./-])(?:feat|feature|fix|hotfix|refactor|chore|release|bugfix|docs|test)/[A-Za-z0-9._/-]+"
    )

    private static let filenameRegex = try! NSRegularExpression(
        pattern: "(?<![A-Za-z0-9_/-])[A-Za-z0-9_.-]+\\.(?:swift|ts|tsx|js|jsx|mjs|cjs|java|kt|py|go|rs|json|yml|yaml|md|sql|sh|plist|css|html|xml)(?![A-Za-z0-9_])"
    )

    private static let commitHashRegex = try! NSRegularExpression(
        pattern: "(?<![A-Za-z0-9_/-])[0-9a-f]{7,40}(?![A-Za-z0-9_])"
    )

    static func findMatches(in text: String) -> [TokenMatch] {
        guard !text.isEmpty else { return [] }
        let fullRange = NSRange(text.startIndex..<text.endIndex, in: text)
        var accepted: [TokenMatch] = []

        func acceptIfNonOverlapping(_ candidate: TokenMatch) {
            if accepted.contains(where: { $0.range.overlaps(candidate.range) }) {
                return
            }
            accepted.append(candidate)
        }

        // 1. External URLs
        for result in urlRegex.matches(in: text, range: fullRange) {
            guard let rawRange = Range(result.range, in: text) else { continue }
            let trimmedRange = trimTrailing(rawRange, in: text, characters: trailingURLPunctuation)
            guard !trimmedRange.isEmpty else { continue }
            let value = String(text[trimmedRange])
            acceptIfNonOverlapping(TokenMatch(
                range: trimmedRange,
                displayText: value,
                copyValue: value,
                isExternalURL: true
            ))
        }

        // 2. Inline backtick code spans
        for result in backtickRegex.matches(in: text, range: fullRange) {
            guard let rawRange = Range(result.range, in: text) else { continue }
            let innerStart = text.index(after: rawRange.lowerBound)
            let innerEnd = text.index(before: rawRange.upperBound)
            guard innerStart < innerEnd else { continue }
            let inner = String(text[innerStart..<innerEnd])
            guard !inner.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
            acceptIfNonOverlapping(TokenMatch(
                range: rawRange,
                displayText: inner,
                copyValue: inner,
                isExternalURL: false
            ))
        }

        // 3. Git branch names
        for result in branchRegex.matches(in: text, range: fullRange) {
            guard let rawRange = Range(result.range, in: text) else { continue }
            let trimmedRange = trimTrailing(rawRange, in: text, characters: trailingBranchPunctuation)
            guard !trimmedRange.isEmpty else { continue }
            let value = String(text[trimmedRange])
            guard let slashIndex = value.firstIndex(of: "/"),
                  value.index(after: slashIndex) < value.endIndex else {
                continue
            }
            acceptIfNonOverlapping(TokenMatch(
                range: trimmedRange,
                displayText: value,
                copyValue: value,
                isExternalURL: false
            ))
        }

        // 4. Source / config filenames (basename before '.' must contain at least one ASCII letter)
        for result in filenameRegex.matches(in: text, range: fullRange) {
            guard let rawRange = Range(result.range, in: text) else { continue }
            let value = String(text[rawRange])
            guard let dotIndex = value.lastIndex(of: ".") else { continue }
            let basename = value[..<dotIndex]
            guard basename.contains(where: { $0.isASCII && $0.isLetter }) else { continue }
            acceptIfNonOverlapping(TokenMatch(
                range: rawRange,
                displayText: value,
                copyValue: value,
                isExternalURL: false
            ))
        }

        // 5. Standalone git commit hashes (must contain both digit and a-f hex letter)
        for result in commitHashRegex.matches(in: text, range: fullRange) {
            guard let rawRange = Range(result.range, in: text) else { continue }
            let value = String(text[rawRange])
            let hasDigit = value.contains(where: { $0 >= "0" && $0 <= "9" })
            let hasHexLetter = value.contains(where: { $0 >= "a" && $0 <= "f" })
            guard hasDigit && hasHexLetter else { continue }
            acceptIfNonOverlapping(TokenMatch(
                range: rawRange,
                displayText: value,
                copyValue: value,
                isExternalURL: false
            ))
        }

        return accepted.sorted { $0.range.lowerBound < $1.range.lowerBound }
    }

    static func buildAttributedString(
        from text: String,
        baseFont: Font,
        baseColor: Color,
        monoFont: Font,
        tokenColor: Color = PulsePalette.sky,
        includeQuotes: Bool = false
    ) -> AttributedString {
        var result = AttributedString()

        if includeQuotes {
            var openQuote = AttributedString("“")
            openQuote.font = .system(size: 12.5, weight: .regular, design: .serif)
            openQuote.foregroundColor = Color.white.opacity(0.36)
            result.append(openQuote)
        }

        let matches = findMatches(in: text)
        var cursor = text.startIndex

        for match in matches {
            if cursor < match.range.lowerBound {
                var plain = AttributedString(String(text[cursor..<match.range.lowerBound]))
                plain.font = baseFont
                plain.foregroundColor = baseColor
                result.append(plain)
            }

            var token = AttributedString(match.displayText)
            token.font = match.isExternalURL ? baseFont : monoFont
            token.foregroundColor = tokenColor
            if let linkURL = match.isExternalURL
                ? URL(string: match.copyValue)
                : makeCopyURL(for: match.copyValue) {
                token.link = linkURL
            }
            result.append(token)
            cursor = match.range.upperBound
        }

        if cursor < text.endIndex {
            var tail = AttributedString(String(text[cursor..<text.endIndex]))
            tail.font = baseFont
            tail.foregroundColor = baseColor
            result.append(tail)
        }

        if includeQuotes && !(text.hasSuffix("…") || text.hasSuffix("...")) {
            var closeQuote = AttributedString("”")
            closeQuote.font = .system(size: 12.5, weight: .regular, design: .serif)
            closeQuote.foregroundColor = Color.white.opacity(0.36)
            result.append(closeQuote)
        }

        return result
    }

    static func decodeCopyValue(from url: URL) -> String? {
        guard url.scheme?.lowercased() == copyScheme else { return nil }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        return components.queryItems?.first(where: { $0.name == "v" })?.value
    }

    private static func makeCopyURL(for value: String) -> URL? {
        var components = URLComponents()
        components.scheme = copyScheme
        components.host = "copy"
        components.queryItems = [URLQueryItem(name: "v", value: value)]
        return components.url
    }

    private static func trimTrailing(
        _ range: Range<String.Index>,
        in text: String,
        characters: Set<Character>
    ) -> Range<String.Index> {
        var end = range.upperBound
        while end > range.lowerBound {
            let prev = text.index(before: end)
            if characters.contains(text[prev]) {
                end = prev
            } else {
                break
            }
        }
        return range.lowerBound..<end
    }
}

struct InlineCopyableText: View {
    let text: String
    var baseFont: Font = NotchTypography.subagentDetail
    var baseColor: Color = Color(agentPulseHex: 0xC8CDD6)
    var monoFont: Font = .system(size: 12, weight: .medium, design: .monospaced)
    var tokenColor: Color = PulsePalette.sky
    var lineLimit: Int? = 3
    var lineSpacing: CGFloat = 3.0
    var includeQuotes: Bool = false
    var onCopyToken: (String) -> Void

    var body: some View {
        let attributed = InlineCopyableTextBuilder.buildAttributedString(
            from: text,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            includeQuotes: includeQuotes
        )
        Text(attributed)
            .lineLimit(lineLimit)
            .lineSpacing(lineSpacing)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .environment(\.openURL, OpenURLAction { url in
                if let copyValue = InlineCopyableTextBuilder.decodeCopyValue(from: url) {
                    onCopyToken(copyValue)
                    return .handled
                }
                if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                    return .systemAction
                }
                return .discarded
            })
    }
}
