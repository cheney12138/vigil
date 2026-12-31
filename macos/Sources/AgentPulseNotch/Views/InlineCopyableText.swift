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

    private struct CachedTokenMatch {
        let nsRange: NSRange
        let displayText: String
        let copyValue: String
        let isExternalURL: Bool
    }

    private struct CachedFindMatchesEntry {
        let exactText: String
        let utf16Count: Int
        let matches: [CachedTokenMatch]
    }

    private static let maxFindMatchesCacheEntries = 128
    private static let findMatchesCacheLock = NSLock()
    private static var findMatchesCache: [String: CachedFindMatchesEntry] = [:]

    static func clearFindMatchesCacheForTesting() {
        findMatchesCacheLock.lock()
        findMatchesCache.removeAll(keepingCapacity: true)
        findMatchesCacheLock.unlock()
    }

    static func findMatches(in text: String) -> [TokenMatch] {
        guard !text.isEmpty else { return [] }
        let utf16Count = text.utf16.count
        findMatchesCacheLock.lock()
        let cachedEntry = findMatchesCache[text]
        findMatchesCacheLock.unlock()
        if let entry = cachedEntry,
           entry.utf16Count == utf16Count,
           entry.exactText.utf16.elementsEqual(text.utf16) {
            return entry.matches.compactMap { cached in
                guard let range = Range(cached.nsRange, in: text) else { return nil }
                return TokenMatch(
                    range: range,
                    displayText: cached.displayText,
                    copyValue: cached.copyValue,
                    isExternalURL: cached.isExternalURL
                )
            }
        }

        let sorted = computeMatches(in: text)
        let cachedMatches = sorted.map { match in
            CachedTokenMatch(
                nsRange: NSRange(match.range, in: text),
                displayText: match.displayText,
                copyValue: match.copyValue,
                isExternalURL: match.isExternalURL
            )
        }
        findMatchesCacheLock.lock()
        if findMatchesCache.count >= maxFindMatchesCacheEntries, findMatchesCache[text] == nil {
            findMatchesCache.removeAll(keepingCapacity: true)
        }
        findMatchesCache[text] = CachedFindMatchesEntry(
            exactText: text,
            utf16Count: utf16Count,
            matches: cachedMatches
        )
        findMatchesCacheLock.unlock()
        return sorted
    }

    private static func computeMatches(in text: String) -> [TokenMatch] {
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

    /// 对超长连续 ASCII 标识符（如 Java 类名方法名、长分支名、文件路径）在驼峰及 `.` `_` `/` `-` `:` 处
    /// 插入零宽断点（`\u{200B}`），避免 CoreText 整词甩到下一行造成上一行右侧大块空白；
    /// 仅作用于展示文本，不影响 `copyValue` 与点击复制结果，未超宽时 0px 完全不可见。
    static func insertingSoftBreaksForLongTokens(_ text: String) -> String {
        guard text.count >= 16 else { return text }
        var result = ""
        result.reserveCapacity(text.count + 16)
        var token = ""

        func flushToken() {
            guard !token.isEmpty else { return }
            if token.count >= 16 {
                let chars = Array(token)
                for i in chars.indices {
                    let ch = chars[i]
                    if i > 0 {
                        let prev = chars[i - 1]
                        let isCamelBoundary = prev.isLowercase && ch.isUppercase
                        let afterDelimiter = prev == "." || prev == "_" || prev == "/" || prev == "-" || prev == ":"
                        if isCamelBoundary || afterDelimiter {
                            result.append("\u{200B}")
                        }
                    }
                    result.append(ch)
                }
            } else {
                result.append(token)
            }
            token.removeAll(keepingCapacity: true)
        }

        for ch in text {
            let isAsciiTokenChar = ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "." || ch == "/" || ch == "-" || ch == ":")
            if isAsciiTokenChar {
                token.append(ch)
            } else {
                flushToken()
                result.append(ch)
            }
        }
        flushToken()
        return result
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
                var plain = AttributedString(
                    insertingSoftBreaksForLongTokens(String(text[cursor..<match.range.lowerBound]))
                )
                plain.font = baseFont
                plain.foregroundColor = baseColor
                result.append(plain)
            }

            var token = AttributedString(insertingSoftBreaksForLongTokens(match.displayText))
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
            var tail = AttributedString(
                insertingSoftBreaksForLongTokens(String(text[cursor..<text.endIndex]))
            )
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

    static let linkAttributeKey = NSAttributedString.Key("vigilCopyableLink")

    /// 判断一段文字是否包含中日韩字符（含全角中文标点）；含 CJK 的段落使用 `.justified` 两端对齐，
    /// 彻底消除中英混排时行尾遇数字/短词整体折行留下的右侧大块空白，同时让纯英文段落维持 `.left` 防大空格。
    static func containsCJK(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if (0x4E00...0x9FFF).contains(v)
                || (0x3400...0x4DBF).contains(v)
                || (0xF900...0xFAFF).contains(v)
                || (0x3000...0x303F).contains(v)
                || (0xFF00...0xFFEF).contains(v) {
                return true
            }
        }
        return false
    }

    /// 构造供 AppKit `NSLayoutManager` 渲染的富文本，支持逐段智能两端对齐（CJK `.justified` / 纯英文 `.left`）、
    /// 超长标识符软断点与独立点击复制属性（不触发系统默认蓝色下划线）。
    static func buildNSAttributedString(
        from text: String,
        baseFont: NSFont,
        baseColor: NSColor,
        monoFont: NSFont,
        tokenColor: NSColor,
        lineSpacing: CGFloat = 3.0,
        includeQuotes: Bool = false
    ) -> NSAttributedString {
        let output = NSMutableAttributedString()
        let quoteSize = baseFont.pointSize
        let quoteFont = NSFont(
            descriptor: NSFont.systemFont(ofSize: quoteSize, weight: .regular).fontDescriptor.withDesign(.serif)
                ?? NSFont.systemFont(ofSize: quoteSize, weight: .regular).fontDescriptor,
            size: quoteSize
        ) ?? NSFont.systemFont(ofSize: quoteSize, weight: .regular)
        let quoteColor = NSColor.white.withAlphaComponent(0.36)

        if includeQuotes {
            output.append(NSAttributedString(
                string: "“",
                attributes: [
                    .font: quoteFont,
                    .foregroundColor: quoteColor,
                ]
            ))
        }

        let matches = findMatches(in: text)
        var cursor = text.startIndex

        for match in matches {
            if cursor < match.range.lowerBound {
                let plainText = insertingSoftBreaksForLongTokens(String(text[cursor..<match.range.lowerBound]))
                output.append(NSAttributedString(
                    string: plainText,
                    attributes: [
                        .font: baseFont,
                        .foregroundColor: baseColor,
                    ]
                ))
            }

            let displayToken = insertingSoftBreaksForLongTokens(match.displayText)
            var attrs: [NSAttributedString.Key: Any] = [
                .font: match.isExternalURL ? baseFont : monoFont,
                .foregroundColor: tokenColor,
            ]
            if let linkURL = match.isExternalURL
                ? URL(string: match.copyValue)
                : makeCopyURL(for: match.copyValue) {
                attrs[linkAttributeKey] = linkURL
            }
            output.append(NSAttributedString(string: displayToken, attributes: attrs))
            cursor = match.range.upperBound
        }

        if cursor < text.endIndex {
            let tailText = insertingSoftBreaksForLongTokens(String(text[cursor..<text.endIndex]))
            output.append(NSAttributedString(
                string: tailText,
                attributes: [
                    .font: baseFont,
                    .foregroundColor: baseColor,
                ]
            ))
        }

        if includeQuotes && !(text.hasSuffix("…") || text.hasSuffix("...")) {
            output.append(NSAttributedString(
                string: "”",
                attributes: [
                    .font: quoteFont,
                    .foregroundColor: quoteColor,
                ]
            ))
        }

        // 逐段设置段落样式：含 CJK 的段落使用 `.justified` 消除右侧锯齿空白，纯英文段落保持 `.left`。
        let fullString = output.string as NSString
        var searchLocation = 0
        while searchLocation < fullString.length {
            let paragraphRange = fullString.paragraphRange(for: NSRange(location: searchLocation, length: 0))
            let paragraphText = fullString.substring(with: paragraphRange)
            let style = NSMutableParagraphStyle()
            style.alignment = containsCJK(paragraphText) ? .justified : .left
            style.lineBreakMode = .byWordWrapping
            style.lineSpacing = lineSpacing
            style.allowsDefaultTighteningForTruncation = true
            output.addAttribute(.paragraphStyle, value: style, range: paragraphRange)
            let nextLocation = NSMaxRange(paragraphRange)
            if nextLocation <= searchLocation { break }
            searchLocation = nextLocation
        }

        return output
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
    var nsBaseFont: NSFont? = nil
    var nsMonoFont: NSFont? = nil
    var lineLimit: Int? = 3
    var lineSpacing: CGFloat = 3.0
    var includeQuotes: Bool = false
    var onCopyToken: (String) -> Void

    private var resolvedNSBaseFont: NSFont {
        nsBaseFont ?? NSFont.systemFont(ofSize: 12, weight: .regular)
    }

    private var resolvedNSMonoFont: NSFont {
        nsMonoFont ?? NSFont.monospacedSystemFont(ofSize: 12, weight: .medium)
    }

    var body: some View {
        JustifiedInlineCopyableTextRepresentable(
            text: text,
            baseFont: resolvedNSBaseFont,
            baseColor: NSColor(baseColor),
            monoFont: resolvedNSMonoFont,
            tokenColor: NSColor(tokenColor),
            lineLimit: lineLimit,
            lineSpacing: lineSpacing,
            includeQuotes: includeQuotes,
            onCopyToken: onCopyToken
        )
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct JustifiedInlineCopyableTextRepresentable: NSViewRepresentable {
    let text: String
    let baseFont: NSFont
    let baseColor: NSColor
    let monoFont: NSFont
    let tokenColor: NSColor
    let lineLimit: Int?
    let lineSpacing: CGFloat
    let includeQuotes: Bool
    let onCopyToken: (String) -> Void

    func makeNSView(context: Context) -> JustifiedInlineTextNSView {
        let view = JustifiedInlineTextNSView()
        apply(to: view)
        return view
    }

    func updateNSView(_ nsView: JustifiedInlineTextNSView, context: Context) {
        apply(to: nsView)
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        nsView: JustifiedInlineTextNSView,
        context: Context
    ) -> CGSize? {
        let resolvedWidth: CGFloat
        if let proposedWidth = proposal.width, proposedWidth.isFinite, proposedWidth > 1 {
            resolvedWidth = proposedWidth
        } else if nsView.bounds.width > 1 {
            resolvedWidth = nsView.bounds.width
        } else {
            resolvedWidth = 480
        }
        let height = nsView.measureHeight(forWidth: resolvedWidth)
        return CGSize(width: resolvedWidth, height: height)
    }

    private func apply(to view: JustifiedInlineTextNSView) {
        view.onCopyToken = onCopyToken
        view.updateContent(
            text: text,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            lineLimit: lineLimit,
            lineSpacing: lineSpacing,
            includeQuotes: includeQuotes
        )
    }
}

@MainActor
final class JustifiedInlineTextNSView: NSView {
    private struct ContentKey: Equatable {
        let text: String
        let baseFontName: String
        let baseFontSize: CGFloat
        let baseColorHex: String
        let monoFontName: String
        let monoFontSize: CGFloat
        let tokenColorHex: String
        let lineLimit: Int?
        let lineSpacing: CGFloat
        let includeQuotes: Bool
    }

    private struct RawInputs {
        let text: String
        let baseFont: NSFont
        let baseColor: NSColor
        let monoFont: NSFont
        let tokenColor: NSColor
        let lineLimit: Int?
        let lineSpacing: CGFloat
        let includeQuotes: Bool
    }

    private let textStorage = NSTextStorage()
    private let layoutManager = NSLayoutManager()
    private let textContainer = NSTextContainer(size: NSSize(width: 480, height: CGFloat.greatestFiniteMagnitude))
    private var lastRawInputs: RawInputs?
    private var lastContentKey: ContentKey?
    private var lastLaidOutWidth: CGFloat = 0
    private var needsEnsureLayout = true
    private var cachedHeightsByWidth: [CGFloat: CGFloat] = [:]
    private static let maxCachedHeights = 32

    var onCopyToken: ((String) -> Void)?

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }
    override var acceptsFirstResponder: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        textContainer.lineFragmentPadding = 0
        textContainer.lineBreakMode = .byTruncatingTail
        layoutManager.addTextContainer(textContainer)
        textStorage.addLayoutManager(layoutManager)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func updateContent(
        text: String,
        baseFont: NSFont,
        baseColor: NSColor,
        monoFont: NSFont,
        tokenColor: NSColor,
        lineLimit: Int?,
        lineSpacing: CGFloat,
        includeQuotes: Bool
    ) {
        if let raw = lastRawInputs,
           raw.text == text,
           raw.lineLimit == lineLimit,
           raw.lineSpacing == lineSpacing,
           raw.includeQuotes == includeQuotes,
           (raw.baseFont === baseFont || raw.baseFont.isEqual(baseFont)),
           (raw.monoFont === monoFont || raw.monoFont.isEqual(monoFont)),
           (raw.baseColor === baseColor || raw.baseColor.isEqual(baseColor)),
           (raw.tokenColor === tokenColor || raw.tokenColor.isEqual(tokenColor)) {
            return
        }

        let rawInputs = RawInputs(
            text: text,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            lineLimit: lineLimit,
            lineSpacing: lineSpacing,
            includeQuotes: includeQuotes
        )
        let key = ContentKey(
            text: text,
            baseFontName: baseFont.fontName,
            baseFontSize: baseFont.pointSize,
            baseColorHex: colorFingerprint(baseColor),
            monoFontName: monoFont.fontName,
            monoFontSize: monoFont.pointSize,
            tokenColorHex: colorFingerprint(tokenColor),
            lineLimit: lineLimit,
            lineSpacing: lineSpacing,
            includeQuotes: includeQuotes
        )
        lastRawInputs = rawInputs
        guard key != lastContentKey else { return }
        lastContentKey = key
        cachedHeightsByWidth.removeAll(keepingCapacity: true)
        lastLaidOutWidth = 0
        needsEnsureLayout = true

        let attributed = InlineCopyableTextBuilder.buildNSAttributedString(
            from: text,
            baseFont: baseFont,
            baseColor: baseColor,
            monoFont: monoFont,
            tokenColor: tokenColor,
            lineSpacing: lineSpacing,
            includeQuotes: includeQuotes
        )
        textStorage.setAttributedString(attributed)
        textContainer.maximumNumberOfLines = lineLimit ?? 0
        textContainer.lineBreakMode = .byTruncatingTail
        if bounds.width > 1 {
            textContainer.size = NSSize(width: bounds.width, height: CGFloat.greatestFiniteMagnitude)
        }
        invalidateIntrinsicContentSize()
        window?.invalidateCursorRects(for: self)
        needsDisplay = true
    }

    private func quantizedWidth(_ width: CGFloat) -> CGFloat {
        (max(1, width) * 2).rounded() / 2
    }

    private func ensureLayoutIfNeeded(forWidth width: CGFloat) {
        let safeWidth = max(1, width)
        if !needsEnsureLayout,
           abs(lastLaidOutWidth - safeWidth) <= 0.5,
           abs(textContainer.size.width - safeWidth) <= 0.5 {
            return
        }
        textContainer.size = NSSize(width: safeWidth, height: CGFloat.greatestFiniteMagnitude)
        layoutManager.ensureLayout(for: textContainer)
        lastLaidOutWidth = safeWidth
        needsEnsureLayout = false
    }

    func measureHeight(forWidth width: CGFloat) -> CGFloat {
        let safeWidth = max(1, width)
        let qWidth = quantizedWidth(safeWidth)
        if let cached = cachedHeightsByWidth[qWidth] {
            return cached
        }
        ensureLayoutIfNeeded(forWidth: safeWidth)
        let used = layoutManager.usedRect(for: textContainer)
        let height = max(1, ceil(used.height))
        if cachedHeightsByWidth.count >= Self.maxCachedHeights {
            cachedHeightsByWidth.removeAll(keepingCapacity: true)
        }
        cachedHeightsByWidth[qWidth] = height
        return height
    }

    override var intrinsicContentSize: NSSize {
        let width = bounds.width > 1 ? bounds.width : 480
        return NSSize(width: NSView.noIntrinsicMetric, height: measureHeight(forWidth: width))
    }

    override func layout() {
        super.layout()
        guard bounds.width > 1, (needsEnsureLayout || abs(bounds.width - lastLaidOutWidth) > 0.5) else { return }
        ensureLayoutIfNeeded(forWidth: bounds.width)
        window?.invalidateCursorRects(for: self)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 1, textStorage.length > 0 else { return }
        ensureLayoutIfNeeded(forWidth: bounds.width)
        let glyphRange = layoutManager.glyphRange(for: textContainer)
        guard glyphRange.length > 0 else { return }
        layoutManager.drawGlyphs(forGlyphRange: glyphRange, at: .zero)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard bounds.contains(local), linkURL(at: local) != nil else {
            return nil
        }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        guard let url = linkURL(at: local) else {
            super.mouseDown(with: event)
            return
        }
        if let copyValue = InlineCopyableTextBuilder.decodeCopyValue(from: url) {
            onCopyToken?(copyValue)
        } else if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            NSWorkspace.shared.open(url)
        }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        guard bounds.width > 1, textStorage.length > 0 else { return }
        ensureLayoutIfNeeded(forWidth: bounds.width)
        let visibleGlyphRange = layoutManager.glyphRange(for: textContainer)
        guard visibleGlyphRange.length > 0 else { return }
        let visibleCharRange = layoutManager.characterRange(forGlyphRange: visibleGlyphRange, actualGlyphRange: nil)

        textStorage.enumerateAttribute(
            InlineCopyableTextBuilder.linkAttributeKey,
            in: visibleCharRange,
            options: []
        ) { value, range, _ in
            guard value is URL else { return }
            let tokenGlyphRange = layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            layoutManager.enumerateEnclosingRects(
                forGlyphRange: tokenGlyphRange,
                withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0),
                in: textContainer
            ) { rect, _ in
                let clipped = rect.intersection(self.bounds)
                if !clipped.isEmpty {
                    self.addCursorRect(clipped, cursor: .pointingHand)
                }
            }
        }
    }

    private func linkURL(at point: NSPoint) -> URL? {
        guard bounds.width > 1, textStorage.length > 0 else { return nil }
        ensureLayoutIfNeeded(forWidth: bounds.width)
        let visibleGlyphRange = layoutManager.glyphRange(for: textContainer)
        guard visibleGlyphRange.length > 0 else { return nil }

        var fraction: CGFloat = 0
        let glyphIdx = layoutManager.glyphIndex(
            for: point,
            in: textContainer,
            fractionOfDistanceThroughGlyph: &fraction
        )
        guard NSLocationInRange(glyphIdx, visibleGlyphRange) else { return nil }
        let glyphRect = layoutManager.boundingRect(
            forGlyphRange: NSRange(location: glyphIdx, length: 1),
            in: textContainer
        )
        guard glyphRect.insetBy(dx: -2, dy: -2).contains(point) else { return nil }

        let charIdx = layoutManager.characterIndexForGlyph(at: glyphIdx)
        guard charIdx < textStorage.length else { return nil }
        return textStorage.attribute(
            InlineCopyableTextBuilder.linkAttributeKey,
            at: charIdx,
            effectiveRange: nil
        ) as? URL
    }

    private func colorFingerprint(_ color: NSColor) -> String {
        guard let rgb = color.usingColorSpace(.sRGB) else {
            return color.description
        }
        return "\(Int((rgb.redComponent * 255).rounded()))-\(Int((rgb.greenComponent * 255).rounded()))-\(Int((rgb.blueComponent * 255).rounded()))-\(Int((rgb.alphaComponent * 255).rounded()))"
    }
}
