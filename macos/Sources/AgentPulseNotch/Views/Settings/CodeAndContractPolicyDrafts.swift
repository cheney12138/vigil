import Foundation

enum PolicyPreGateCategory: String, CaseIterable, Identifiable, Sendable {
    case commandGuards
    case codeRules
    case deliveryContracts

    var id: String { rawValue }

    var title: String {
        switch self {
        case .commandGuards: return "命令拦截"
        case .codeRules: return "代码禁写规则"
        case .deliveryContracts: return "提交前检查"
        }
    }
}

struct CodeRulePrefillDraft: Equatable, Sendable {
    let scope: PolicyRuleScope
    let cwd: String?
    let files: [String]
    let exclude: [String]
    let forbidPattern: String
    let forbidImportsFrom: [String]
    let commentPolicy: CommentPolicyConfig?
    let protectPath: Bool
    let ignoreCommentLines: Bool
    let severity: String // "red" | "amber"
    let reason: String
    let fixHint: String
    let sourceLabel: String?

    init(
        scope: PolicyRuleScope = .global,
        cwd: String? = nil,
        files: [String] = ["**/*"],
        exclude: [String] = [],
        forbidPattern: String = "",
        forbidImportsFrom: [String] = [],
        commentPolicy: CommentPolicyConfig? = nil,
        protectPath: Bool = false,
        ignoreCommentLines: Bool = true,
        severity: String = "red",
        reason: String,
        fixHint: String = "",
        sourceLabel: String? = nil
    ) {
        self.scope = scope
        self.cwd = cwd
        self.files = files
        self.exclude = exclude
        self.forbidPattern = forbidPattern
        self.forbidImportsFrom = forbidImportsFrom
        self.commentPolicy = commentPolicy
        self.protectPath = protectPath
        self.ignoreCommentLines = ignoreCommentLines
        self.severity = severity
        self.reason = reason
        self.fixHint = fixHint
        self.sourceLabel = sourceLabel
    }
}

/// 代码规则表单中的开箱预设（架构边界与注释规范）。
struct CodeRuleBoundaryPreset: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let reason: String
    let files: [String]
    let exclude: [String]
    let forbidImportsFrom: [String]
    let fixHint: String

    static let builtIn: [CodeRuleBoundaryPreset] = [
        CodeRuleBoundaryPreset(
            id: "java-layer",
            title: "Java 分层禁引用",
            reason: "Java 领域层禁止直接引用基础设施或 DAO 包",
            files: ["src/main/java/**/domain/**"],
            exclude: ["src/test/**"],
            forbidImportsFrom: ["com.company.infra.**", "*.dao.*", "java.sql.*"],
            fixHint: "请通过领域接口（Port/Repository）解耦"
        ),
        CodeRuleBoundaryPreset(
            id: "ts-domain-no-io",
            title: "TS 领域层禁 I/O",
            reason: "TS 纯领域层禁止直接引用 Node I/O 或适配器",
            files: ["src/domain/**"],
            exclude: ["**/*.test.ts"],
            forbidImportsFrom: ["src/adapters/**", "node:fs", "node:child_process"],
            fixHint: "将 I/O 操作移至 src/adapters/ 并通过端口注入"
        ),
        CodeRuleBoundaryPreset(
            id: "swiftui-view-isolation",
            title: "SwiftUI 视图隔离",
            reason: "SwiftUI 视图层禁止直接引入网络或底层实现模块",
            files: ["macos/Sources/**/Views/**"],
            exclude: [],
            forbidImportsFrom: ["Darwin", "AgentPulseNotch/Network/**"],
            fixHint: "通过 PulseStore 或 ViewModel 暴露只读状态与动作"
        ),
    ]
}

enum CommentPolicyPresetOption: String, CaseIterable, Identifiable, Sendable {
    case off
    case urlsOnly
    case docLinksAndUrls
    case custom

    var id: String { rawValue }

    var title: String {
        switch self {
        case .off: return "全量放行（默认关闭）"
        case .urlsOnly: return "仅放行 HTTP(S) 链接"
        case .docLinksAndUrls: return "放行 {@link} 与 HTTP(S)"
        case .custom: return "自定义组合"
        }
    }

    static func infer(from config: CommentPolicyConfig?) -> CommentPolicyPresetOption {
        guard let config, config.isActive else { return .off }
        let urls = config.allowUrls ?? true
        let issueRefs = config.allowIssueRefs ?? true
        let docLinks = config.allowLanguageDocLinks ?? true
        let docstrings = config.allowDocstrings ?? true
        if urls && !issueRefs && !docLinks && !docstrings {
            return .urlsOnly
        }
        if urls && issueRefs && docLinks && !docstrings {
            return .docLinksAndUrls
        }
        return .custom
    }

    func buildConfig(existing: CommentPolicyConfig) -> CommentPolicyConfig {
        switch self {
        case .off:
            return CommentPolicyConfig(
                mode: "off",
                allowUrls: true,
                allowIssueRefs: true,
                issueRefPattern: existing.issueRefPattern,
                allowLanguageDocLinks: true,
                allowDocstrings: true,
                scope: "added_lines_only"
            )
        case .urlsOnly:
            return CommentPolicyConfig(
                mode: "structured_only",
                allowUrls: true,
                allowIssueRefs: false,
                issueRefPattern: existing.issueRefPattern,
                allowLanguageDocLinks: false,
                allowDocstrings: false,
                scope: "added_lines_only"
            )
        case .docLinksAndUrls:
            return CommentPolicyConfig(
                mode: "structured_only",
                allowUrls: true,
                allowIssueRefs: true,
                issueRefPattern: existing.issueRefPattern,
                allowLanguageDocLinks: true,
                allowDocstrings: false,
                scope: "added_lines_only"
            )
        case .custom:
            return CommentPolicyConfig(
                mode: "structured_only",
                allowUrls: existing.allowUrls ?? true,
                allowIssueRefs: existing.allowIssueRefs ?? true,
                issueRefPattern: existing.issueRefPattern,
                allowLanguageDocLinks: existing.allowLanguageDocLinks ?? true,
                allowDocstrings: existing.allowDocstrings ?? true,
                scope: "added_lines_only"
            )
        }
    }
}

/// 从拒绝事件 / 静默风险生成项目级规则草稿（默认绑定当前项目，不写入全局）。
enum IncidentRuleDraftBuilder {
    static func fromDeniedInteraction(_ request: InteractionRequest, cwd: String?) -> PolicyRulePrefillDraft? {
        guard let cmd = request.command?.trimmingCharacters(in: .whitespacesAndNewlines), !cmd.isEmpty else {
            return nil
        }
        let tokens = cmd.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !tokens.isEmpty else { return nil }
        let baseTokens = tokens.prefix(min(tokens.count, 2))
        let escaped = baseTokens.map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: #"\s+"#)
        let lead = shouldAddWordBoundary(to: baseTokens.first?.unicodeScalars.first) ? #"\b"# : ""
        let trail = shouldAddWordBoundary(to: baseTokens.last?.unicodeScalars.last) ? #"\b"# : ""
        let pattern = "\(lead)\(escaped)\(trail)"
        let normalizedCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scope: PolicyRuleScope = (normalizedCwd?.isEmpty == false) ? .privateProject : .global
        return PolicyRulePrefillDraft(
            pattern: pattern,
            action: "deny",
            reason: "已拦截重复误操作：\(baseTokens.joined(separator: " "))",
            scope: scope,
            workspaceCwd: (normalizedCwd?.isEmpty == false) ? normalizedCwd : nil,
            sampleCommand: cmd
        )
    }

    private static func shouldAddWordBoundary(to scalar: Unicode.Scalar?) -> Bool {
        guard let scalar else { return false }
        return scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || scalar == "_")
    }

    static func fromSilentRiskFinding(
        _ finding: SilentRiskFinding,
        cwd: String?
    ) -> CodeRulePrefillDraft {
        let normalizedCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scope: PolicyRuleScope = (normalizedCwd?.isEmpty == false) ? .privateProject : .global
        let targetFile = finding.filePath.trimmingCharacters(in: .whitespacesAndNewlines)
        let files: [String] = targetFile.isEmpty ? ["**/*"] : [targetFile]
        let snippet = finding.snippet?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let escapedSnippet = snippet.isEmpty ? "" : NSRegularExpression.escapedPattern(for: String(snippet.prefix(64)))
        let isProtect = finding.isUnsolicitedMarkdown || finding.isInstructionBloatEdit
        return CodeRulePrefillDraft(
            scope: scope,
            cwd: (normalizedCwd?.isEmpty == false) ? normalizedCwd : nil,
            files: files,
            forbidPattern: isProtect ? "" : escapedSnippet,
            protectPath: isProtect,
            severity: finding.isHigh ? "red" : "amber",
            reason: "固化拦截：\(finding.displayLabel)",
            fixHint: finding.detail,
            sourceLabel: "静默风险明细"
        )
    }
}

struct DeliveryContractPrefillDraft: Equatable, Sendable {
    let scope: PolicyRuleScope
    let cwd: String?
    let whenModified: [String]
    let exclude: [String]
    let requireVerify: [String]
    let label: String
    let verifyHint: String
    let sourceLabel: String?

    init(
        scope: PolicyRuleScope = .global,
        cwd: String? = nil,
        whenModified: [String] = ["src/**"],
        exclude: [String] = [],
        requireVerify: [String] = [],
        label: String,
        verifyHint: String = "",
        sourceLabel: String? = nil
    ) {
        self.scope = scope
        self.cwd = cwd
        self.whenModified = whenModified
        self.exclude = exclude
        self.requireVerify = requireVerify
        self.label = label
        self.verifyHint = verifyHint
        self.sourceLabel = sourceLabel
    }
}
