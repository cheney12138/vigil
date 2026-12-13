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
        self.protectPath = protectPath
        self.ignoreCommentLines = ignoreCommentLines
        self.severity = severity
        self.reason = reason
        self.fixHint = fixHint
        self.sourceLabel = sourceLabel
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
