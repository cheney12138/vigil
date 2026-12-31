import Foundation

// ============================================================================
// Canonical IPC & Projection Models (1:1 aligned with src/domain/types.ts & src/ports/live.ts)
// ============================================================================

public enum HealthLevel: String, Codable, Sendable, Equatable {
    case healthy
    case watch
    case alert

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HealthLevel(rawValue: raw) ?? .healthy
    }

    public var label: String {
        switch self {
        case .healthy: return "健康"
        case .watch: return "关注"
        case .alert: return "告警"
        }
    }
}

public enum LifecycleState: String, Codable, Sendable, Equatable {
    case idle
    case thinking
    case executingTool = "executing_tool"
    case waitingUser = "waiting_user"
    case compacting
    case aborted
    case stalled

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = LifecycleState(rawValue: raw) ?? .idle
    }

    public var label: String {
        switch self {
        case .idle: return "空闲"
        case .thinking: return "思考中"
        case .executingTool: return "执行工具"
        case .waitingUser: return "等待确认"
        case .compacting: return "压缩上下文"
        case .aborted: return "已中断"
        case .stalled: return "疑似卡住"
        }
    }

    public var isBusy: Bool {
        switch self {
        case .thinking, .executingTool, .compacting:
            return true
        case .idle, .waitingUser, .aborted, .stalled:
            return false
        }
    }
}

public enum EpisodePhase: String, Codable, Sendable, Equatable {
    case exploring
    case mutating
    case verifying
    case recovering

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = EpisodePhase(rawValue: raw) ?? .exploring
    }

    public var label: String {
        switch self {
        case .exploring: return "探索"
        case .mutating: return "修改"
        case .verifying: return "验证"
        case .recovering: return "排错"
        }
    }
}

public enum EvidenceLevel: String, Codable, Sendable, Equatable {
    case runtimeProbed = "runtime_probed"
    case verifiedPass = "verified_pass"
    case unverifiedMutation = "unverified_mutation"
    case failingLoop = "failing_loop"
    case staticOnly = "static_only"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = EvidenceLevel(rawValue: raw) ?? .staticOnly
    }

    public var badgeLabel: String {
        switch self {
        case .runtimeProbed: return "运行时取证"
        case .verifiedPass: return "命令通过"
        case .unverifiedMutation: return "无验证修改"
        case .failingLoop: return "报错循环"
        case .staticOnly: return "纯静态阅读"
        }
    }
}

public enum RuleAlertSeverity: String, Codable, Sendable, Equatable {
    case watch
    case alert

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = RuleAlertSeverity(rawValue: raw) ?? .watch
    }
}

public struct RuleAlert: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let code: String
    public let severity: RuleAlertSeverity
    public let episodeId: String
    public let title: String
    public let detail: String
    public let factIds: [String]
    public let metricValue: Double
    public let threshold: Double
    public let detectedAt: Double
    public let resolved: Bool?

    private enum CodingKeys: String, CodingKey {
        case id, code, severity, episodeId, title, detail, factIds
        case metricValue, threshold, detectedAt, resolved
    }

    public init(
        id: String,
        code: String,
        severity: RuleAlertSeverity,
        episodeId: String,
        title: String,
        detail: String,
        factIds: [String],
        metricValue: Double,
        threshold: Double,
        detectedAt: Double,
        resolved: Bool? = nil
    ) {
        self.id = id
        self.code = code
        self.severity = severity
        self.episodeId = episodeId
        self.title = title
        self.detail = detail
        self.factIds = factIds
        self.metricValue = metricValue
        self.threshold = threshold
        self.detectedAt = detectedAt
        self.resolved = resolved
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        code = container.tolerant(String.self, forKey: .code) ?? ""
        severity = container.tolerant(RuleAlertSeverity.self, forKey: .severity) ?? .watch
        episodeId = container.tolerant(String.self, forKey: .episodeId) ?? ""
        title = container.tolerant(String.self, forKey: .title) ?? ""
        detail = container.tolerant(String.self, forKey: .detail) ?? ""
        factIds = container.tolerant([String].self, forKey: .factIds) ?? []
        metricValue = container.tolerant(Double.self, forKey: .metricValue) ?? 0
        threshold = container.tolerant(Double.self, forKey: .threshold) ?? 0
        detectedAt = container.tolerant(Double.self, forKey: .detectedAt) ?? 0
        resolved = container.tolerant(Bool.self, forKey: .resolved)
    }

    public var isResolved: Bool { resolved == true }
}

public struct Episode: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let turnIndex: Int
    public let phase: EpisodePhase
    public let startedAt: Double
    public let endedAt: Double?
    public let factIds: [String]
    public let actionCount: Int
    public let toolsUsed: [String: Int]
    public let evidenceLevel: EvidenceLevel
    public let touchedFiles: [String]
    public let inspectedFiles: [String]
    public let probeCount: Int
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let mutationCount: Int
    public let ruleAlerts: [RuleAlert]

    private enum CodingKeys: String, CodingKey {
        case id, turnIndex, phase, startedAt, endedAt, factIds, actionCount
        case toolsUsed, evidenceLevel, touchedFiles, inspectedFiles
        case probeCount, verifyPassCount, verifyFailCount, mutationCount, ruleAlerts
    }

    public init(
        id: String,
        turnIndex: Int,
        phase: EpisodePhase,
        startedAt: Double,
        endedAt: Double? = nil,
        factIds: [String],
        actionCount: Int,
        toolsUsed: [String: Int],
        evidenceLevel: EvidenceLevel,
        touchedFiles: [String],
        inspectedFiles: [String],
        probeCount: Int,
        verifyPassCount: Int,
        verifyFailCount: Int,
        mutationCount: Int,
        ruleAlerts: [RuleAlert]
    ) {
        self.id = id
        self.turnIndex = turnIndex
        self.phase = phase
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.factIds = factIds
        self.actionCount = actionCount
        self.toolsUsed = toolsUsed
        self.evidenceLevel = evidenceLevel
        self.touchedFiles = touchedFiles
        self.inspectedFiles = inspectedFiles
        self.probeCount = probeCount
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.mutationCount = mutationCount
        self.ruleAlerts = ruleAlerts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        turnIndex = container.tolerant(Int.self, forKey: .turnIndex) ?? 0
        phase = container.tolerant(EpisodePhase.self, forKey: .phase) ?? .exploring
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt)
        factIds = container.tolerant([String].self, forKey: .factIds) ?? []
        actionCount = container.tolerant(Int.self, forKey: .actionCount) ?? 0
        toolsUsed = container.tolerant([String: Int].self, forKey: .toolsUsed) ?? [:]
        evidenceLevel = container.tolerant(EvidenceLevel.self, forKey: .evidenceLevel) ?? .staticOnly
        touchedFiles = container.tolerant([String].self, forKey: .touchedFiles) ?? []
        inspectedFiles = container.tolerant([String].self, forKey: .inspectedFiles) ?? []
        probeCount = container.tolerant(Int.self, forKey: .probeCount) ?? 0
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        mutationCount = container.tolerant(Int.self, forKey: .mutationCount) ?? 0
        ruleAlerts = container.lossyArray(RuleAlert.self, forKey: .ruleAlerts)
    }

    public var durationSeconds: Double? {
        guard let endedAt else { return nil }
        return max(0, (endedAt - startedAt) / 1000.0)
    }
}

// MARK: - Turn 级投影（任务轮次，比 Episode 更贴近用户心智）

/// 一轮任务内部的紧凑阶段切片，用来画「探索 4 → 修改 8 → 验证✓ 2」这样的轨迹胶囊。
public struct TurnMicroStep: Codable, Sendable, Equatable {
    public let phase: EpisodePhase
    public let actionCount: Int
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let mutationCount: Int
    public let probeCount: Int

    private enum CodingKeys: String, CodingKey {
        case phase, actionCount, verifyPassCount, verifyFailCount, mutationCount, probeCount
    }

    public init(
        phase: EpisodePhase,
        actionCount: Int,
        verifyPassCount: Int,
        verifyFailCount: Int,
        mutationCount: Int,
        probeCount: Int
    ) {
        self.phase = phase
        self.actionCount = actionCount
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.mutationCount = mutationCount
        self.probeCount = probeCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        phase = container.tolerant(EpisodePhase.self, forKey: .phase) ?? .exploring
        actionCount = container.tolerant(Int.self, forKey: .actionCount) ?? 0
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        mutationCount = container.tolerant(Int.self, forKey: .mutationCount) ?? 0
        probeCount = container.tolerant(Int.self, forKey: .probeCount) ?? 0
    }

    /// 该切片是否值得画出来（纯 0 动作的空切片直接跳过）。
    public var isRenderable: Bool {
        actionCount > 0 || verifyPassCount > 0 || verifyFailCount > 0 || probeCount > 0
    }
}

// MARK: - 具象执行节点 / 代码改动 / 子任务活动（v0.7，全部 0-Token 确定性事实）

/// 一轮任务里的「具象关键节点」（编辑了哪个文件、跑了什么命令、哪一步报错），
/// 用来取代「探索 8 > 修改 12」这种零信息量的彩虹计数条。
/// - `kind` / `status` 故意保持 `String`：daemon 未来新增类型时旧客户端只回落成通用样式，
///   绝不会因为枚举 rawValue 不认识而把整帧快照打挂。
public struct TurnTimelineStep: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let ts: Double
    /// "edit" | "verify" | "command" | "subagent" | "alert"（未知值一律按通用节点渲染）。
    public let kind: String
    public let label: String
    public let detail: String?
    /// "running" | "ok" | "fail"（未知值按 "ok" 处理）。
    public let status: String
    /// 连续重复次数（同一报错重复 3 次 → 徽标 ×3）。
    public let count: Int?
    public let durationMs: Double?

    private enum CodingKeys: String, CodingKey {
        case id, ts, kind, label, detail, status, count, durationMs
    }

    public init(
        id: String,
        ts: Double,
        kind: String,
        label: String,
        detail: String? = nil,
        status: String,
        count: Int? = nil,
        durationMs: Double? = nil
    ) {
        self.id = id
        self.ts = ts
        self.kind = kind
        self.label = label
        self.detail = detail
        self.status = status
        self.count = count
        self.durationMs = durationMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
        kind = container.tolerant(String.self, forKey: .kind) ?? "command"
        label = container.tolerant(String.self, forKey: .label) ?? ""
        detail = container.tolerant(String.self, forKey: .detail)
        status = container.tolerant(String.self, forKey: .status) ?? "ok"
        count = container.tolerant(Int.self, forKey: .count)
        durationMs = container.tolerant(Double.self, forKey: .durationMs)
    }

    public var isRunning: Bool { status == "running" }
    public var isFailed: Bool { status == "fail" }
}

/// 单个文件的 0-Token 代码级改动汇总（增删行数 + 触达的符号名）。
/// 只由 daemon 下发「项目改动文件」，`/tmp/*.png` 这类噪音在 UI 侧还会再过滤一次。
public struct FileChangeSummary: Codable, Sendable, Identifiable, Equatable {
    public var id: String { path }

    public let path: String
    public let addedLines: Int
    public let removedLines: Int
    public let symbols: [String]
    public let editCount: Int
    public let fromGit: Bool?
    public let fileCategory: String?

    public init(
        path: String,
        addedLines: Int,
        removedLines: Int,
        symbols: [String] = [],
        editCount: Int = 0,
        fromGit: Bool? = nil,
        fileCategory: String? = nil
    ) {
        self.path = path
        self.addedLines = addedLines
        self.removedLines = removedLines
        self.symbols = symbols
        self.editCount = editCount
        self.fromGit = fromGit
        self.fileCategory = fileCategory
    }

    private enum CodingKeys: String, CodingKey {
        case path, addedLines, removedLines, symbols, editCount, fromGit, fileCategory
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = container.tolerant(String.self, forKey: .path) ?? ""
        addedLines = container.tolerant(Int.self, forKey: .addedLines) ?? 0
        removedLines = container.tolerant(Int.self, forKey: .removedLines) ?? 0
        symbols = container.tolerant([String].self, forKey: .symbols) ?? []
        editCount = container.tolerant(Int.self, forKey: .editCount) ?? 0
        fromGit = container.tolerant(Bool.self, forKey: .fromGit)
        fileCategory = container.tolerant(String.self, forKey: .fileCategory)
    }

    private static let dataOrDocExtensions: Set<String> = [
        "md", "markdown", "txt", "rst", "adoc", "log",
        "json", "jsonl", "ndjson", "csv", "tsv",
        "svg", "css", "html", "htm", "lock",
    ]

    /// 解析文件语义分类：优先信任 daemon 下发的 `fileCategory`；老 daemon 未传时按文件名与扩展名容错回落推断。
    public var resolvedFileCategory: String {
        if let explicit = fileCategory?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        let normalized = path
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        let basename = (normalized as NSString).lastPathComponent.lowercased()
        let ext = (basename as NSString).pathExtension.lowercased()

        if basename == "package.json"
            || (basename.hasPrefix("tsconfig") && basename.hasSuffix(".json"))
            || basename == "pom.xml"
            || basename == "project.yml"
            || basename == "info.plist"
            || basename.hasPrefix(".env")
            || basename.hasPrefix("dockerfile") {
            return "config_high_impact"
        }
        if Self.dataOrDocExtensions.contains(ext) {
            return "data_or_doc"
        }
        return "source"
    }

    public var isDataOrDocCategory: Bool { resolvedFileCategory == "data_or_doc" }
    public var isHighImpactConfigCategory: Bool { resolvedFileCategory == "config_high_impact" }
}

/// 会话内置 subagent 活动（Pi 的 `subagent` 工具 / herdr 子终端）。
public struct SubagentActivity: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let taskSnippet: String
    /// "running" | "done" | "fail"（未知值按已完成处理）。
    public let status: String
    public let startedAt: Double
    public let endedAt: Double?
    public let detail: String?

    private enum CodingKeys: String, CodingKey {
        case id, name, taskSnippet, status, startedAt, endedAt, detail
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        name = container.tolerant(String.self, forKey: .name) ?? ""
        taskSnippet = container.tolerant(String.self, forKey: .taskSnippet) ?? ""
        status = container.tolerant(String.self, forKey: .status) ?? "done"
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt)
        detail = container.tolerant(String.self, forKey: .detail)
    }

    public var isRunning: Bool { status == "running" }
    public var isFailed: Bool { status == "fail" }

    public var durationSeconds: Double? {
        guard let endedAt, endedAt > startedAt else { return nil }
        return max(0, (endedAt - startedAt) / 1000.0)
    }
}

/// v1.0 长任务清单步骤（0-Token 确定性结构化进度）。
public struct PlanStepItem: Codable, Equatable, Sendable {
    public let title: String
    public let status: String

    public init(title: String, status: String) {
        self.title = title
        self.status = status
    }

    private enum CodingKeys: String, CodingKey {
        case title, status
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        title = container.tolerant(String.self, forKey: .title) ?? ""
        status = container.tolerant(String.self, forKey: .status) ?? "pending"
    }

    public var isDone: Bool { status == "done" }
    public var isInProgress: Bool { status == "in_progress" }
    public var isFailed: Bool { status == "failed" }
    public var isSkipped: Bool { status == "skipped" }
}

/// v1.1 交付验收四级结论（对未知枚举值宽容回落 `.unknown`）。
public enum DeliveryVerdict: String, Codable, Equatable, Sendable {
    case verifiedPass = "verified_pass"
    case unverifiedMutation = "unverified_mutation"
    case failingExit = "failing_exit"
    case readOnly = "read_only"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = DeliveryVerdict(rawValue: raw) ?? .unknown
    }
}

/// v1.1 三秒交付质检单：把「改了几文件 + 实测是否通过 + 追问指令」收敛为单行凭据。
public struct DeliveryReceipt: Codable, Equatable, Sendable {
    public let verdict: String
    public let summary: String
    public let mutatedSourceFiles: Int
    public let followUpPrompt: String?
    public let uncoveredStacks: [String]?
    public let gitReconciled: Bool?
    public let policyViolationCount: Int?
    public let sandboxBlocked: Bool?
    public let sandboxBlockedCommand: String?
    public let mutatedNonCodeFiles: Int?
    public let verificationScope: String?

    public init(
        verdict: String,
        summary: String,
        mutatedSourceFiles: Int,
        followUpPrompt: String? = nil,
        uncoveredStacks: [String]? = nil,
        gitReconciled: Bool? = nil,
        policyViolationCount: Int? = nil,
        sandboxBlocked: Bool? = nil,
        sandboxBlockedCommand: String? = nil,
        mutatedNonCodeFiles: Int? = nil,
        verificationScope: String? = nil
    ) {
        self.verdict = verdict
        self.summary = summary
        self.mutatedSourceFiles = mutatedSourceFiles
        self.followUpPrompt = followUpPrompt
        self.uncoveredStacks = uncoveredStacks
        self.gitReconciled = gitReconciled
        self.policyViolationCount = policyViolationCount
        self.sandboxBlocked = sandboxBlocked
        self.sandboxBlockedCommand = sandboxBlockedCommand
        self.mutatedNonCodeFiles = mutatedNonCodeFiles
        self.verificationScope = verificationScope
    }

    private enum CodingKeys: String, CodingKey {
        case verdict, summary, mutatedSourceFiles, followUpPrompt, uncoveredStacks, gitReconciled
        case policyViolationCount, sandboxBlocked, sandboxBlockedCommand
        case mutatedNonCodeFiles, verificationScope
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        verdict = container.tolerant(String.self, forKey: .verdict) ?? "read_only"
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        mutatedSourceFiles = container.tolerant(Int.self, forKey: .mutatedSourceFiles) ?? 0
        followUpPrompt = container.tolerant(String.self, forKey: .followUpPrompt)
        uncoveredStacks = container.tolerant([String].self, forKey: .uncoveredStacks)
        gitReconciled = container.tolerant(Bool.self, forKey: .gitReconciled)
        policyViolationCount = container.tolerant(Int.self, forKey: .policyViolationCount)
        sandboxBlocked = container.tolerant(Bool.self, forKey: .sandboxBlocked)
        sandboxBlockedCommand = container.tolerant(String.self, forKey: .sandboxBlockedCommand)
        mutatedNonCodeFiles = container.tolerant(Int.self, forKey: .mutatedNonCodeFiles)
        verificationScope = container.tolerant(String.self, forKey: .verificationScope)
    }

    public var parsedVerdict: DeliveryVerdict {
        DeliveryVerdict(rawValue: verdict) ?? .unknown
    }

    public var isVerifiedPass: Bool { verdict == "verified_pass" }
    public var isUnverifiedMutation: Bool { verdict == "unverified_mutation" }
    public var isSandboxBlocked: Bool { sandboxBlocked == true && isUnverifiedMutation }
    public var isFailingExit: Bool { verdict == "failing_exit" }
    public var isReadOnly: Bool { verdict == "read_only" }
    public var hasUncoveredStacks: Bool { !(uncoveredStacks ?? []).isEmpty }
    public var isNonCodeOnlyMutation: Bool { isReadOnly && (mutatedNonCodeFiles ?? 0) > 0 }
    public var isConfigVerificationScope: Bool { verificationScope == "config" }
}

/// 运行期预算与上下文水位告警（0-Token 确定性护栏）。
public struct WaveBudgetAlert: Codable, Equatable, Sendable {
    public let severity: String // "amber" | "red"
    public let reason: String
    public let suggestion: String

    public init(
        severity: String = "amber",
        reason: String,
        suggestion: String
    ) {
        self.severity = severity
        self.reason = reason
        self.suggestion = suggestion
    }

    private enum CodingKeys: String, CodingKey {
        case severity, reason, suggestion
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        severity = container.tolerant(String.self, forKey: .severity) ?? "amber"
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
        suggestion = container.tolerant(String.self, forKey: .suggestion) ?? ""
    }

    public var isRed: Bool { severity == "red" }
}

/// 波次实时 Token 开销与上下文水位遥测。
public struct WaveLiveTelemetry: Codable, Equatable, Sendable {
    public let inputTokens: Int
    public let outputTokens: Int
    public let totalTokens: Int
    public let llmCalls: Int
    public let estimatedCostUsd: Double?
    public let latestContextTokens: Int?
    public let contextWindowTokens: Int?
    public let contextFillRatio: Double?
    public let model: String?
    public let budgetAlert: WaveBudgetAlert?

    public init(
        inputTokens: Int = 0,
        outputTokens: Int = 0,
        totalTokens: Int = 0,
        llmCalls: Int = 0,
        estimatedCostUsd: Double? = nil,
        latestContextTokens: Int? = nil,
        contextWindowTokens: Int? = nil,
        contextFillRatio: Double? = nil,
        model: String? = nil,
        budgetAlert: WaveBudgetAlert? = nil
    ) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.totalTokens = totalTokens
        self.llmCalls = llmCalls
        self.estimatedCostUsd = estimatedCostUsd
        self.latestContextTokens = latestContextTokens
        self.contextWindowTokens = contextWindowTokens
        self.contextFillRatio = contextFillRatio
        self.model = model
        self.budgetAlert = budgetAlert
    }

    private enum CodingKeys: String, CodingKey {
        case inputTokens, outputTokens, totalTokens, llmCalls
        case estimatedCostUsd, latestContextTokens, contextWindowTokens
        case contextFillRatio, model, budgetAlert
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        inputTokens = container.tolerant(Int.self, forKey: .inputTokens) ?? 0
        outputTokens = container.tolerant(Int.self, forKey: .outputTokens) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens) ?? 0
        llmCalls = container.tolerant(Int.self, forKey: .llmCalls) ?? 0
        estimatedCostUsd = container.tolerant(Double.self, forKey: .estimatedCostUsd)
        latestContextTokens = container.tolerant(Int.self, forKey: .latestContextTokens)
        contextWindowTokens = container.tolerant(Int.self, forKey: .contextWindowTokens)
        contextFillRatio = container.tolerant(Double.self, forKey: .contextFillRatio)
        model = container.tolerant(String.self, forKey: .model)
        budgetAlert = container.tolerant(WaveBudgetAlert.self, forKey: .budgetAlert)
    }
}

/// 会话长寿与膨胀体检的单项原因枚举（对齐 src/domain/types.ts SessionHygieneReasonCode，未知值安全回落 `.unknown`）。
public enum SessionHygieneReasonCode: String, Codable, Equatable, Sendable {
    case compactionFloorHigh = "compaction_floor_high"
    case compactionCountHigh = "compaction_count_high"
    case contextFillHigh = "context_fill_high"
    case cacheThrashing = "cache_thrashing"
    case multimodalBloat = "multimodal_bloat"
    case diskFootprintBloat = "disk_footprint_bloat"
    case latencyDegraded = "latency_degraded"
    case memoryDriftCompounded = "memory_drift_compounded"
    case multiWatchCompounded = "multi_watch_compounded"
    case idleCacheCold = "idle_cache_cold"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = SessionHygieneReasonCode(rawValue: raw) ?? .unknown
    }
}

/// 会话健康裁决推荐动作（SSOT，对齐 TS HygieneRecommendedAction）。
public enum HygieneRecommendedAction: String, Codable, Equatable, Hashable, Sendable {
    case none = "none"
    case compact = "compact"
    case newSession = "new_session"
    case unknown = "unknown"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HygieneRecommendedAction(rawValue: raw) ?? .unknown
    }
}

/// 会话健康裁决严重度（SSOT，对齐 TS HygieneDecisionSeverity）。
public enum HygieneDecisionSeverity: String, Codable, Equatable, Hashable, Sendable {
    case none = "none"
    case passive = "passive"
    case gentle = "gentle"
    case advisory = "advisory"
    case urgent = "urgent"
    case unknown = "unknown"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HygieneDecisionSeverity(rawValue: raw) ?? .unknown
    }
}

/// 会话健康裁决抑制原因（SSOT，对齐 TS HygieneSuppressedReason）。
public enum HygieneSuppressedReason: String, Codable, Equatable, Hashable, Sendable {
    case healthy = "healthy"
    case runningSilent = "running_silent"
    case belowThreshold = "below_threshold"
    case headlessSurface = "headless_surface"
    case snoozedByUser = "snoozed_by_user"
    case falsePositiveMuted = "false_positive_muted"
    case postCompactionGrace = "post_compaction_grace"
    case globalNetworkCongestion = "global_network_congestion"
    case coldCacheDisabled = "cold_cache_disabled"
    case unknown = "unknown"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HygieneSuppressedReason(rawValue: raw) ?? .unknown
    }
}

/// 各端视图展示门控布尔开关（SSOT 由 TS 唯一计算，Swift 零阈值纯渲染）。
public struct SessionHygieneSurfaceFlags: Codable, Equatable, Sendable {
    public let collapsedPill: Bool
    public let completionPeek: Bool
    public let runningCardStrip: Bool
    public let settledCardCallout: Bool

    public init(
        collapsedPill: Bool = false,
        completionPeek: Bool = false,
        runningCardStrip: Bool = false,
        settledCardCallout: Bool = false
    ) {
        self.collapsedPill = collapsedPill
        self.completionPeek = completionPeek
        self.runningCardStrip = runningCardStrip
        self.settledCardCallout = settledCardCallout
    }

    private enum CodingKeys: String, CodingKey {
        case collapsedPill, completionPeek, runningCardStrip, settledCardCallout
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        collapsedPill = container.tolerant(Bool.self, forKey: .collapsedPill) ?? false
        completionPeek = container.tolerant(Bool.self, forKey: .completionPeek) ?? false
        runningCardStrip = container.tolerant(Bool.self, forKey: .runningCardStrip) ?? false
        settledCardCallout = container.tolerant(Bool.self, forKey: .settledCardCallout) ?? false
    }
}

/// 依据抽屉单行「指标当前值 vs 触发线」人类可读条目。
public struct SessionHygieneEvidenceLine: Codable, Equatable, Sendable {
    public let label: String
    public let current: String
    public let threshold: String
    public let triggered: Bool

    public init(
        label: String = "",
        current: String = "",
        threshold: String = "",
        triggered: Bool = false
    ) {
        self.label = label
        self.current = current
        self.threshold = threshold
        self.triggered = triggered
    }

    private enum CodingKeys: String, CodingKey {
        case label, current, threshold, triggered
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        label = container.tolerant(String.self, forKey: .label) ?? ""
        current = container.tolerant(String.self, forKey: .current) ?? ""
        threshold = container.tolerant(String.self, forKey: .threshold) ?? ""
        triggered = container.tolerant(Bool.self, forKey: .triggered) ?? false
    }
}

/// TS 领域层预组装的自解释中文展示文案（Swift 直接绑定）。
public struct SessionHygieneCopy: Codable, Equatable, Sendable {
    public let badgeTitle: String
    public let cardTitle: String
    public let compactTitle: String
    public let explanation: String
    public let primaryActionTitle: String
    public let secondaryActionTitle: String?
    public let evidenceLines: [SessionHygieneEvidenceLine]

    public init(
        badgeTitle: String = "",
        cardTitle: String = "",
        compactTitle: String = "",
        explanation: String = "",
        primaryActionTitle: String = "",
        secondaryActionTitle: String? = nil,
        evidenceLines: [SessionHygieneEvidenceLine] = []
    ) {
        self.badgeTitle = badgeTitle
        self.cardTitle = cardTitle
        self.compactTitle = compactTitle
        self.explanation = explanation
        self.primaryActionTitle = primaryActionTitle
        self.secondaryActionTitle = secondaryActionTitle
        self.evidenceLines = evidenceLines
    }

    private enum CodingKeys: String, CodingKey {
        case badgeTitle, cardTitle, compactTitle, explanation
        case primaryActionTitle, secondaryActionTitle, evidenceLines
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        badgeTitle = container.tolerant(String.self, forKey: .badgeTitle) ?? ""
        cardTitle = container.tolerant(String.self, forKey: .cardTitle) ?? ""
        compactTitle = container.tolerant(String.self, forKey: .compactTitle) ?? ""
        explanation = container.tolerant(String.self, forKey: .explanation) ?? ""
        primaryActionTitle = container.tolerant(String.self, forKey: .primaryActionTitle) ?? ""
        secondaryActionTitle = container.tolerant(String.self, forKey: .secondaryActionTitle)
        evidenceLines = container.lossyArray(SessionHygieneEvidenceLine.self, forKey: .evidenceLines)
    }
}

/// 规范裁决所采信的实测值与动态生效阈值快照。
public struct SessionHygieneDecisionEvidence: Codable, Equatable, Sendable {
    public let metrics: [String: Double]
    public let thresholds: [String: Double]

    public init(
        metrics: [String: Double] = [:],
        thresholds: [String: Double] = [:]
    ) {
        self.metrics = metrics
        self.thresholds = thresholds
    }

    private enum CodingKeys: String, CodingKey {
        case metrics, thresholds
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawMetrics = container.tolerant([String: LossyDecodableElement<Double>].self, forKey: .metrics) ?? [:]
        metrics = rawMetrics.compactMapValues { element in
            guard let val = element.value, val.isFinite else { return nil }
            return val
        }
        let rawThresholds = container.tolerant([String: LossyDecodableElement<Double>].self, forKey: .thresholds) ?? [:]
        thresholds = rawThresholds.compactMapValues { element in
            guard let val = element.value, val.isFinite else { return nil }
            return val
        }
    }
}

/// TS 领域层唯一权威裁决对象（SSOT，对齐 TS SessionHygieneDecision）。
public struct SessionHygieneDecision: Codable, Equatable, Sendable {
    public let decisionVersion: Int
    public let recommendedAction: HygieneRecommendedAction
    public let severity: HygieneDecisionSeverity
    public let guidanceTier: HygieneGuidanceTier?
    public let primaryReasonCode: SessionHygieneReasonCode?
    public let suppressedReason: HygieneSuppressedReason?
    public let reclaimableTokens: Int?
    public let effectiveWindowTokens: Int?
    public let compactionRetentionRatio: Double?
    public let surfaces: SessionHygieneSurfaceFlags
    public let copy: SessionHygieneCopy
    public let evidence: SessionHygieneDecisionEvidence

    public init(
        decisionVersion: Int = 1,
        recommendedAction: HygieneRecommendedAction = .none,
        severity: HygieneDecisionSeverity = .none,
        guidanceTier: HygieneGuidanceTier? = nil,
        primaryReasonCode: SessionHygieneReasonCode? = nil,
        suppressedReason: HygieneSuppressedReason? = nil,
        reclaimableTokens: Int? = nil,
        effectiveWindowTokens: Int? = nil,
        compactionRetentionRatio: Double? = nil,
        surfaces: SessionHygieneSurfaceFlags = SessionHygieneSurfaceFlags(),
        copy: SessionHygieneCopy = SessionHygieneCopy(),
        evidence: SessionHygieneDecisionEvidence = SessionHygieneDecisionEvidence()
    ) {
        self.decisionVersion = decisionVersion
        self.recommendedAction = recommendedAction
        self.severity = severity
        self.guidanceTier = guidanceTier
        self.primaryReasonCode = primaryReasonCode
        self.suppressedReason = suppressedReason
        self.reclaimableTokens = reclaimableTokens
        self.effectiveWindowTokens = effectiveWindowTokens
        self.compactionRetentionRatio = compactionRetentionRatio
        self.surfaces = surfaces
        self.copy = copy
        self.evidence = evidence
    }

    private enum CodingKeys: String, CodingKey {
        case decisionVersion, recommendedAction, severity, guidanceTier
        case primaryReasonCode, suppressedReason, reclaimableTokens
        case effectiveWindowTokens, compactionRetentionRatio, surfaces, copy, evidence
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        decisionVersion = container.tolerant(Int.self, forKey: .decisionVersion) ?? 1
        recommendedAction = container.tolerant(HygieneRecommendedAction.self, forKey: .recommendedAction) ?? .none
        severity = container.tolerant(HygieneDecisionSeverity.self, forKey: .severity) ?? .none
        guidanceTier = container.tolerant(HygieneGuidanceTier.self, forKey: .guidanceTier)
        primaryReasonCode = container.tolerant(SessionHygieneReasonCode.self, forKey: .primaryReasonCode)
        suppressedReason = container.tolerant(HygieneSuppressedReason.self, forKey: .suppressedReason)
        reclaimableTokens = container.tolerant(Int.self, forKey: .reclaimableTokens)
        effectiveWindowTokens = container.tolerant(Int.self, forKey: .effectiveWindowTokens)
        compactionRetentionRatio = container.tolerant(Double.self, forKey: .compactionRetentionRatio)
        surfaces = container.tolerant(SessionHygieneSurfaceFlags.self, forKey: .surfaces) ?? SessionHygieneSurfaceFlags()
        copy = container.tolerant(SessionHygieneCopy.self, forKey: .copy) ?? SessionHygieneCopy()
        evidence = container.tolerant(SessionHygieneDecisionEvidence.self, forKey: .evidence) ?? SessionHygieneDecisionEvidence()
    }
}

/// 会话长寿与膨胀体检的单项原因（0-Token 确定性）。
public struct SessionHygieneReason: Codable, Equatable, Sendable {
    public let code: String
    public let severity: String // "watch" | "alert"
    public let label: String
    public let detail: String

    /// 解析后的强类型原因枚举（未知未来字段值回落 `.unknown`）。
    public var reasonCode: SessionHygieneReasonCode {
        SessionHygieneReasonCode(rawValue: code) ?? .unknown
    }

    public init(
        code: String,
        severity: String,
        label: String,
        detail: String
    ) {
        self.code = code
        self.severity = severity
        self.label = label
        self.detail = detail
    }

    public init(
        code: SessionHygieneReasonCode,
        severity: String,
        label: String,
        detail: String
    ) {
        self.init(code: code.rawValue, severity: severity, label: label, detail: detail)
    }

    private enum CodingKeys: String, CodingKey {
        case code, severity, label, detail
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        code = container.tolerant(String.self, forKey: .code) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "watch"
        label = container.tolerant(String.self, forKey: .label) ?? ""
        detail = container.tolerant(String.self, forKey: .detail) ?? ""
    }
}

/// Prompt 缓存温度状态（与 `src/domain/types.ts` CacheWarmthState 1:1 对齐）。
public enum CacheWarmthState: String, Codable, Sendable, Equatable {
    case hot
    case cooling
    case cold
    case exempt

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CacheWarmthState(rawValue: raw) ?? .exempt
    }
}

/// 客户端缓存保活能力分级（与 `src/domain/types.ts` CacheKeepaliveCapability 1:1 对齐）。
public enum CacheKeepaliveCapability: String, Codable, Sendable, Equatable {
    case nativeSilent = "native_silent"
    case nativeTurn = "native_turn"
    case alertOnly = "alert_only"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CacheKeepaliveCapability(rawValue: raw) ?? .alertOnly
    }
}

/// 会话级缓存保活状态机（与 `src/domain/types.ts` CacheKeepaliveStatus 1:1 对齐）。
public enum CacheKeepaliveStatus: String, Codable, Sendable, Equatable {
    case off
    case armed
    case pinging
    case pausedGuard = "paused_guard"
    case exhausted
    case alertOnly = "alert_only"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CacheKeepaliveStatus(rawValue: raw) ?? .off
    }
}

/// 会话 Prompt 缓存温度与自动保活实时投影（0-Token 确定性，随 SessionHygieneReport 下发）。
public struct CacheWarmthProjection: Codable, Equatable, Sendable {
    public let state: CacheWarmthState
    public let cacheSupported: Bool
    public let ttlMs: Int
    public let ttlSource: String
    public let lastWarmTs: Double?
    public let expiresAt: Double?
    public let remainingMs: Int?
    public let estimatedReadRatio: Double?
    public let capability: CacheKeepaliveCapability
    public let keepaliveStatus: CacheKeepaliveStatus
    public let keepalivePingCount: Int
    public let keepaliveMaxPings: Int
    public let keepaliveTokensSpent: Int?
    public let nextPingAt: Double?
    public let guardReason: String?

    public init(
        state: CacheWarmthState,
        cacheSupported: Bool = false,
        ttlMs: Int = 0,
        ttlSource: String = "",
        lastWarmTs: Double? = nil,
        expiresAt: Double? = nil,
        remainingMs: Int? = nil,
        estimatedReadRatio: Double? = nil,
        capability: CacheKeepaliveCapability = .alertOnly,
        keepaliveStatus: CacheKeepaliveStatus = .off,
        keepalivePingCount: Int = 0,
        keepaliveMaxPings: Int = 3,
        keepaliveTokensSpent: Int? = nil,
        nextPingAt: Double? = nil,
        guardReason: String? = nil
    ) {
        self.state = state
        self.cacheSupported = cacheSupported
        self.ttlMs = ttlMs
        self.ttlSource = ttlSource
        self.lastWarmTs = lastWarmTs
        self.expiresAt = expiresAt
        self.remainingMs = remainingMs
        self.estimatedReadRatio = estimatedReadRatio
        self.capability = capability
        self.keepaliveStatus = keepaliveStatus
        self.keepalivePingCount = keepalivePingCount
        self.keepaliveMaxPings = keepaliveMaxPings
        self.keepaliveTokensSpent = keepaliveTokensSpent
        self.nextPingAt = nextPingAt
        self.guardReason = guardReason
    }

    private enum CodingKeys: String, CodingKey {
        case state
        case cacheSupported
        case ttlMs
        case ttlSource
        case lastWarmTs
        case expiresAt
        case remainingMs
        case estimatedReadRatio
        case capability
        case keepaliveStatus
        case keepalivePingCount
        case keepaliveMaxPings
        case keepaliveTokensSpent
        case nextPingAt
        case guardReason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        state = container.tolerant(CacheWarmthState.self, forKey: .state) ?? .exempt
        cacheSupported = container.tolerant(Bool.self, forKey: .cacheSupported) ?? false
        ttlMs = container.tolerant(Int.self, forKey: .ttlMs) ?? 0
        ttlSource = container.tolerant(String.self, forKey: .ttlSource) ?? ""
        lastWarmTs = container.tolerant(Double.self, forKey: .lastWarmTs)
        expiresAt = container.tolerant(Double.self, forKey: .expiresAt)
        remainingMs = container.tolerant(Int.self, forKey: .remainingMs)
        estimatedReadRatio = container.tolerant(Double.self, forKey: .estimatedReadRatio)
        capability = container.tolerant(CacheKeepaliveCapability.self, forKey: .capability) ?? .alertOnly
        keepaliveStatus = container.tolerant(CacheKeepaliveStatus.self, forKey: .keepaliveStatus) ?? .off
        keepalivePingCount = container.tolerant(Int.self, forKey: .keepalivePingCount) ?? 0
        keepaliveMaxPings = container.tolerant(Int.self, forKey: .keepaliveMaxPings) ?? 3
        keepaliveTokensSpent = container.tolerant(Int.self, forKey: .keepaliveTokensSpent)
        nextPingAt = container.tolerant(Double.self, forKey: .nextPingAt)
        guardReason = container.tolerant(String.self, forKey: .guardReason)
    }
}

/// 会话长寿与膨胀体检报告（0-Token 确定性，随 WorkWave 下发）。
public struct SessionHygieneReport: Codable, Equatable, Sendable {
    public let sessionId: String
    public let level: String // "healthy" | "watch" | "rollover_recommended"
    public let headline: String
    public let summary: String
    public let reasons: [SessionHygieneReason]
    public let compactionCount: Int
    public let contextFillRatio: Double?
    public let postCompactionFloorRatio: Double?
    public let postCompactionFloorTokens: Int?
    public let sessionAgeHours: Double
    public let turnCount: Int
    public let latencyDegradationRatio: Double?
    public let recentMedianLatencyMs: Int?
    public let totalFootprintBytes: Int64?
    public let tempFileCount: Int?
    public let tempFileBytes: Int64?
    public let inspectPath: String?
    public let trashablePaths: [String]?
    public let latestContextTokens: Int?
    public let contextWindowTokens: Int?
    public let recentCacheHitRatio: Double?
    public let recentUncachedTokens: Int?
    public let activeWindowImageCount: Int?
    public let idleMinutes: Int?
    public let traceId: String?
    public let decision: SessionHygieneDecision?
    public let lastPreCompactionTokens: Int?
    public let compactionRetentionRatio: Double?
    public let prefixRetentionRatio: Double?
    public let cacheWarmth: CacheWarmthProjection?

    public var isRolloverRecommended: Bool { level == "rollover_recommended" }
    public var isWatch: Bool { level == "watch" }

    public init(
        sessionId: String,
        level: String,
        headline: String,
        summary: String,
        reasons: [SessionHygieneReason] = [],
        compactionCount: Int = 0,
        contextFillRatio: Double? = nil,
        postCompactionFloorRatio: Double? = nil,
        postCompactionFloorTokens: Int? = nil,
        sessionAgeHours: Double = 0,
        turnCount: Int = 0,
        latencyDegradationRatio: Double? = nil,
        recentMedianLatencyMs: Int? = nil,
        totalFootprintBytes: Int64? = nil,
        tempFileCount: Int? = nil,
        tempFileBytes: Int64? = nil,
        inspectPath: String? = nil,
        trashablePaths: [String]? = nil,
        latestContextTokens: Int? = nil,
        contextWindowTokens: Int? = nil,
        recentCacheHitRatio: Double? = nil,
        recentUncachedTokens: Int? = nil,
        activeWindowImageCount: Int? = nil,
        idleMinutes: Int? = nil,
        traceId: String? = nil,
        decision: SessionHygieneDecision? = nil,
        lastPreCompactionTokens: Int? = nil,
        compactionRetentionRatio: Double? = nil,
        prefixRetentionRatio: Double? = nil,
        cacheWarmth: CacheWarmthProjection? = nil
    ) {
        self.sessionId = sessionId
        self.level = level
        self.headline = headline
        self.summary = summary
        self.reasons = reasons
        self.compactionCount = compactionCount
        self.contextFillRatio = contextFillRatio
        self.postCompactionFloorRatio = postCompactionFloorRatio
        self.postCompactionFloorTokens = postCompactionFloorTokens
        self.sessionAgeHours = sessionAgeHours
        self.turnCount = turnCount
        self.latencyDegradationRatio = latencyDegradationRatio
        self.recentMedianLatencyMs = recentMedianLatencyMs
        self.totalFootprintBytes = totalFootprintBytes
        self.tempFileCount = tempFileCount
        self.tempFileBytes = tempFileBytes
        self.inspectPath = inspectPath
        self.trashablePaths = trashablePaths
        self.latestContextTokens = latestContextTokens
        self.contextWindowTokens = contextWindowTokens
        self.recentCacheHitRatio = recentCacheHitRatio
        self.recentUncachedTokens = recentUncachedTokens
        self.activeWindowImageCount = activeWindowImageCount
        self.idleMinutes = idleMinutes
        self.traceId = traceId
        self.decision = decision
        self.lastPreCompactionTokens = lastPreCompactionTokens
        self.compactionRetentionRatio = compactionRetentionRatio
        self.prefixRetentionRatio = prefixRetentionRatio
        self.cacheWarmth = cacheWarmth
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, level, headline, summary, reasons
        case compactionCount, contextFillRatio, postCompactionFloorRatio, postCompactionFloorTokens
        case sessionAgeHours, turnCount, latencyDegradationRatio, recentMedianLatencyMs
        case totalFootprintBytes, tempFileCount, tempFileBytes, inspectPath, trashablePaths
        case latestContextTokens, contextWindowTokens, recentCacheHitRatio, recentUncachedTokens, activeWindowImageCount
        case idleMinutes, traceId
        case decision, lastPreCompactionTokens, compactionRetentionRatio, prefixRetentionRatio
        case cacheWarmth
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        level = container.tolerant(String.self, forKey: .level) ?? "healthy"
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        reasons = container.tolerant([SessionHygieneReason].self, forKey: .reasons) ?? []
        compactionCount = container.tolerant(Int.self, forKey: .compactionCount) ?? 0
        contextFillRatio = container.tolerant(Double.self, forKey: .contextFillRatio)
        postCompactionFloorRatio = container.tolerant(Double.self, forKey: .postCompactionFloorRatio)
        postCompactionFloorTokens = container.tolerant(Int.self, forKey: .postCompactionFloorTokens)
        sessionAgeHours = container.tolerant(Double.self, forKey: .sessionAgeHours) ?? 0
        turnCount = container.tolerant(Int.self, forKey: .turnCount) ?? 0
        latencyDegradationRatio = container.tolerant(Double.self, forKey: .latencyDegradationRatio)
        recentMedianLatencyMs = container.tolerant(Int.self, forKey: .recentMedianLatencyMs)
        totalFootprintBytes = container.tolerant(Int64.self, forKey: .totalFootprintBytes)
        tempFileCount = container.tolerant(Int.self, forKey: .tempFileCount)
        tempFileBytes = container.tolerant(Int64.self, forKey: .tempFileBytes)
        inspectPath = container.tolerant(String.self, forKey: .inspectPath)
        trashablePaths = container.tolerant([String].self, forKey: .trashablePaths)
        latestContextTokens = container.tolerant(Int.self, forKey: .latestContextTokens)
        contextWindowTokens = container.tolerant(Int.self, forKey: .contextWindowTokens)
        recentCacheHitRatio = container.tolerant(Double.self, forKey: .recentCacheHitRatio)
        recentUncachedTokens = container.tolerant(Int.self, forKey: .recentUncachedTokens)
        activeWindowImageCount = container.tolerant(Int.self, forKey: .activeWindowImageCount)
        idleMinutes = container.tolerant(Int.self, forKey: .idleMinutes)
        traceId = try container.decodeIfPresent(String.self, forKey: .traceId)
        decision = container.tolerant(SessionHygieneDecision.self, forKey: .decision)
        lastPreCompactionTokens = container.tolerant(Int.self, forKey: .lastPreCompactionTokens)
        compactionRetentionRatio = container.tolerant(Double.self, forKey: .compactionRetentionRatio)
        prefixRetentionRatio = container.tolerant(Double.self, forKey: .prefixRetentionRatio)
        cacheWarmth = container.tolerant(CacheWarmthProjection.self, forKey: .cacheWarmth)
    }
}

/// 免疫追溯标量指标值（支持 String / Double / Int / Bool，对齐 TS ImmuneMetricScalar）。
public enum ImmuneMetricValue: Codable, Equatable, Sendable {
    case string(String)
    case double(Double)
    case int(Int)
    case bool(Bool)

    public var displayString: String {
        switch self {
        case let .string(value):
            return value
        case let .int(value):
            return String(value)
        case let .double(value):
            if value.isFinite, value.truncatingRemainder(dividingBy: 1) == 0, abs(value) < Double(Int.max) {
                return String(Int(value))
            }
            return String(value)
        case let .bool(value):
            return value ? "true" : "false"
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let boolValue = try? container.decode(Bool.self) {
            self = .bool(boolValue)
            return
        }
        if let intValue = try? container.decode(Int.self) {
            self = .int(intValue)
            return
        }
        if let doubleValue = try? container.decode(Double.self) {
            self = .double(doubleValue)
            return
        }
        if let stringValue = try? container.decode(String.self) {
            self = .string(stringValue)
            return
        }
        throw DecodingError.typeMismatch(
            ImmuneMetricValue.self,
            DecodingError.Context(
                codingPath: decoder.codingPath,
                debugDescription: "Expected String, Int, Double, or Bool for ImmuneMetricValue"
            )
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value):
            try container.encode(value)
        case let .double(value):
            try container.encode(value)
        case let .int(value):
            try container.encode(value)
        case let .bool(value):
            try container.encode(value)
        }
    }
}

/// 免疫追溯判定依据明细（对齐 TS ImmuneTraceEvidence）。
public struct ImmuneTraceEvidenceDTO: Codable, Equatable, Sendable {
    public let citedFactIds: [String]
    public let summary: String
    public let metrics: [String: ImmuneMetricValue]?
    public let thresholds: [String: ImmuneMetricValue]?
    public let errorFingerprint: String?
    public let commandNormalized: String?
    public let affectedFiles: [String]?
    public let guidanceTier: HygieneGuidanceTier?

    public init(
        citedFactIds: [String] = [],
        summary: String = "",
        metrics: [String: ImmuneMetricValue]? = nil,
        thresholds: [String: ImmuneMetricValue]? = nil,
        errorFingerprint: String? = nil,
        commandNormalized: String? = nil,
        affectedFiles: [String]? = nil,
        guidanceTier: HygieneGuidanceTier? = nil
    ) {
        self.citedFactIds = citedFactIds
        self.summary = summary
        self.metrics = metrics
        self.thresholds = thresholds
        self.errorFingerprint = errorFingerprint
        self.commandNormalized = commandNormalized
        self.affectedFiles = affectedFiles
        self.guidanceTier = guidanceTier
    }

    private enum CodingKeys: String, CodingKey {
        case citedFactIds, summary, metrics, thresholds
        case errorFingerprint, commandNormalized, affectedFiles, guidanceTier
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        citedFactIds = container.lossyArray(String.self, forKey: .citedFactIds)
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        metrics = container.tolerant([String: ImmuneMetricValue].self, forKey: .metrics)
        thresholds = container.tolerant([String: ImmuneMetricValue].self, forKey: .thresholds)
        errorFingerprint = container.tolerant(String.self, forKey: .errorFingerprint)
        commandNormalized = container.tolerant(String.self, forKey: .commandNormalized)
        affectedFiles = container.lossyOptionalArray(String.self, forKey: .affectedFiles)
        guidanceTier = container.tolerant(HygieneGuidanceTier.self, forKey: .guidanceTier)
    }
}

/// 免疫追溯反事实结算结果（对齐 TS ImmuneCounterfactualResult）。
public struct ImmuneCounterfactualDTO: Codable, Equatable, Sendable {
    public let status: String
    public let evaluatedAt: Double?
    public let extraFailureSteps: Int?
    public let extraWastedMs: Double?
    public let note: String?
    public let outcomeCode: HygieneSessionOutcome?

    public init(
        status: String = "pending",
        evaluatedAt: Double? = nil,
        extraFailureSteps: Int? = nil,
        extraWastedMs: Double? = nil,
        note: String? = nil,
        outcomeCode: HygieneSessionOutcome? = nil
    ) {
        self.status = status
        self.evaluatedAt = evaluatedAt
        self.extraFailureSteps = extraFailureSteps
        self.extraWastedMs = extraWastedMs
        self.note = note
        self.outcomeCode = outcomeCode
    }

    private enum CodingKeys: String, CodingKey {
        case status, evaluatedAt, extraFailureSteps, extraWastedMs, note, outcomeCode
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = container.tolerant(String.self, forKey: .status) ?? "pending"
        evaluatedAt = container.tolerant(Double.self, forKey: .evaluatedAt)
        extraFailureSteps = container.tolerant(Int.self, forKey: .extraFailureSteps)
        extraWastedMs = container.tolerant(Double.self, forKey: .extraWastedMs)
        note = container.tolerant(String.self, forKey: .note)
        outcomeCode = container.tolerant(HygieneSessionOutcome.self, forKey: .outcomeCode)
    }
}

/// 免疫追溯单条记录详情（对齐 TS ImmuneTraceRecord）。
public struct ImmuneTraceDetailDTO: Codable, Equatable, Sendable {
    public let traceId: String
    public let timestamp: Double
    public let sessionId: String
    public let waveId: String?
    public let agent: String
    public let projectKey: String?
    public let ruleId: String
    public let category: String
    public let mode: String
    public let evidence: ImmuneTraceEvidenceDTO
    public let counterfactual: ImmuneCounterfactualDTO
    public let userFeedback: String
    public let feedbackNote: String?
    public let feedbackAt: Double?

    public init(
        traceId: String,
        timestamp: Double = 0,
        sessionId: String = "",
        waveId: String? = nil,
        agent: String = "",
        projectKey: String? = nil,
        ruleId: String = "",
        category: String = "",
        mode: String = "",
        evidence: ImmuneTraceEvidenceDTO = ImmuneTraceEvidenceDTO(),
        counterfactual: ImmuneCounterfactualDTO = ImmuneCounterfactualDTO(),
        userFeedback: String = "none",
        feedbackNote: String? = nil,
        feedbackAt: Double? = nil
    ) {
        self.traceId = traceId
        self.timestamp = timestamp
        self.sessionId = sessionId
        self.waveId = waveId
        self.agent = agent
        self.projectKey = projectKey
        self.ruleId = ruleId
        self.category = category
        self.mode = mode
        self.evidence = evidence
        self.counterfactual = counterfactual
        self.userFeedback = userFeedback
        self.feedbackNote = feedbackNote
        self.feedbackAt = feedbackAt
    }

    private enum CodingKeys: String, CodingKey {
        case traceId, timestamp, sessionId, waveId, agent, projectKey
        case ruleId, category, mode, evidence, counterfactual
        case userFeedback, feedbackNote, feedbackAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        traceId = container.tolerant(String.self, forKey: .traceId) ?? ""
        timestamp = container.tolerant(Double.self, forKey: .timestamp) ?? 0
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        waveId = container.tolerant(String.self, forKey: .waveId)
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        projectKey = container.tolerant(String.self, forKey: .projectKey)
        ruleId = container.tolerant(String.self, forKey: .ruleId) ?? ""
        category = container.tolerant(String.self, forKey: .category) ?? ""
        mode = container.tolerant(String.self, forKey: .mode) ?? ""
        evidence = container.tolerant(ImmuneTraceEvidenceDTO.self, forKey: .evidence) ?? ImmuneTraceEvidenceDTO()
        counterfactual = container.tolerant(ImmuneCounterfactualDTO.self, forKey: .counterfactual) ?? ImmuneCounterfactualDTO()
        userFeedback = container.tolerant(String.self, forKey: .userFeedback) ?? "none"
        feedbackNote = container.tolerant(String.self, forKey: .feedbackNote)
        feedbackAt = container.tolerant(Double.self, forKey: .feedbackAt)
    }
}

// ============================================================================
// Multi-Agent Causal Topology & Cross-Agent Reconciliation (Milestone 6)
// ============================================================================

public enum AgentTopologyNodeKind: String, Codable, Equatable, Sendable {
    case orchestrator
    case worker
    case inSessionSubagent = "in_session_subagent"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AgentTopologyNodeKind(rawValue: raw) ?? .worker
    }
}

public enum AgentTopologyNodeStatus: String, Codable, Equatable, Sendable {
    case running
    case stalled
    case slow
    case waitingUser = "waiting_user"
    case done
    case failed
    case aborted

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AgentTopologyNodeStatus(rawValue: raw) ?? .done
    }
}

public enum SubagentReconciliationVerdict: String, Codable, Equatable, Sendable {
    case verifiedPass = "verified_pass"
    case unverifiedClaim = "unverified_claim"
    case failingClaim = "failing_claim"
    case readOnly = "read_only"
    case inProgress = "in_progress"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = SubagentReconciliationVerdict(rawValue: raw) ?? .unknown
    }
}

public struct SubagentReconciliationReport: Codable, Equatable, Sendable {
    public let verdict: SubagentReconciliationVerdict
    public let summary: String
    public let claimedCompleted: Bool
    public let mutatedSourceFiles: Int
    public let uncoveredStacks: [String]?
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let verifiedByOrchestrator: Bool?
    public let citedFactIds: [String]?
    public let traceId: String?

    public init(
        verdict: SubagentReconciliationVerdict = .unknown,
        summary: String = "",
        claimedCompleted: Bool = false,
        mutatedSourceFiles: Int = 0,
        uncoveredStacks: [String]? = nil,
        verifyPassCount: Int = 0,
        verifyFailCount: Int = 0,
        verifiedByOrchestrator: Bool? = nil,
        citedFactIds: [String]? = nil,
        traceId: String? = nil
    ) {
        self.verdict = verdict
        self.summary = summary
        self.claimedCompleted = claimedCompleted
        self.mutatedSourceFiles = mutatedSourceFiles
        self.uncoveredStacks = uncoveredStacks
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.verifiedByOrchestrator = verifiedByOrchestrator
        self.citedFactIds = citedFactIds
        self.traceId = traceId
    }

    private enum CodingKeys: String, CodingKey {
        case verdict, summary, claimedCompleted, mutatedSourceFiles, uncoveredStacks
        case verifyPassCount, verifyFailCount, verifiedByOrchestrator, citedFactIds, traceId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        verdict = container.tolerant(SubagentReconciliationVerdict.self, forKey: .verdict) ?? .unknown
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        claimedCompleted = container.tolerant(Bool.self, forKey: .claimedCompleted) ?? false
        mutatedSourceFiles = container.tolerant(Int.self, forKey: .mutatedSourceFiles) ?? 0
        uncoveredStacks = container.lossyOptionalArray(String.self, forKey: .uncoveredStacks)
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        verifiedByOrchestrator = container.tolerant(Bool.self, forKey: .verifiedByOrchestrator)
        citedFactIds = container.lossyOptionalArray(String.self, forKey: .citedFactIds)
        traceId = container.tolerant(String.self, forKey: .traceId)
    }
}

public struct AgentTopologyNodeAttribution: Codable, Equatable, Sendable {
    public let elapsedMs: Double
    public let activeMs: Double
    public let blockedMs: Double
    public let durationShare: Double
    public let totalTokens: Int?
    public let tokenShare: Double?
    public let estimatedCostUsd: Double?
    public let costShare: Double?
    public let contextFillRatio: Double?
    public let isCriticalPath: Bool
    public let isBottleneck: Bool
    public let bottleneckReason: String?

    public init(
        elapsedMs: Double = 0,
        activeMs: Double = 0,
        blockedMs: Double = 0,
        durationShare: Double = 0,
        totalTokens: Int? = nil,
        tokenShare: Double? = nil,
        estimatedCostUsd: Double? = nil,
        costShare: Double? = nil,
        contextFillRatio: Double? = nil,
        isCriticalPath: Bool = false,
        isBottleneck: Bool = false,
        bottleneckReason: String? = nil
    ) {
        self.elapsedMs = elapsedMs
        self.activeMs = activeMs
        self.blockedMs = blockedMs
        self.durationShare = durationShare
        self.totalTokens = totalTokens
        self.tokenShare = tokenShare
        self.estimatedCostUsd = estimatedCostUsd
        self.costShare = costShare
        self.contextFillRatio = contextFillRatio
        self.isCriticalPath = isCriticalPath
        self.isBottleneck = isBottleneck
        self.bottleneckReason = bottleneckReason
    }

    private enum CodingKeys: String, CodingKey {
        case elapsedMs, activeMs, blockedMs, durationShare
        case totalTokens, tokenShare, estimatedCostUsd, costShare, contextFillRatio
        case isCriticalPath, isBottleneck, bottleneckReason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        elapsedMs = container.tolerant(Double.self, forKey: .elapsedMs) ?? 0
        activeMs = container.tolerant(Double.self, forKey: .activeMs) ?? 0
        blockedMs = container.tolerant(Double.self, forKey: .blockedMs) ?? 0
        durationShare = container.tolerant(Double.self, forKey: .durationShare) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens)
        tokenShare = container.tolerant(Double.self, forKey: .tokenShare)
        estimatedCostUsd = container.tolerant(Double.self, forKey: .estimatedCostUsd)
        costShare = container.tolerant(Double.self, forKey: .costShare)
        contextFillRatio = container.tolerant(Double.self, forKey: .contextFillRatio)
        isCriticalPath = container.tolerant(Bool.self, forKey: .isCriticalPath) ?? false
        isBottleneck = container.tolerant(Bool.self, forKey: .isBottleneck) ?? false
        bottleneckReason = container.tolerant(String.self, forKey: .bottleneckReason)
    }
}

public struct AgentTopologyNode: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let parentId: String?
    public let depth: Int
    public let kind: AgentTopologyNodeKind
    public let sessionId: String?
    public let agentType: String
    public let label: String
    public let taskSnippet: String?
    public let status: AgentTopologyNodeStatus
    public let phase: EpisodePhase
    public let health: HealthLevel
    public let startedAt: Double
    public let endedAt: Double?
    public let errorCount: Int
    public let touchedFiles: [String]
    public let conflictingFiles: [String]?
    public let stalledDetail: String?
    public let attribution: AgentTopologyNodeAttribution
    public let reconciliation: SubagentReconciliationReport
    public let remediationPrompt: String?

    public init(
        id: String,
        parentId: String? = nil,
        depth: Int = 0,
        kind: AgentTopologyNodeKind = .worker,
        sessionId: String? = nil,
        agentType: String = "pi",
        label: String = "",
        taskSnippet: String? = nil,
        status: AgentTopologyNodeStatus = .done,
        phase: EpisodePhase = .exploring,
        health: HealthLevel = .healthy,
        startedAt: Double = 0,
        endedAt: Double? = nil,
        errorCount: Int = 0,
        touchedFiles: [String] = [],
        conflictingFiles: [String]? = nil,
        stalledDetail: String? = nil,
        attribution: AgentTopologyNodeAttribution = AgentTopologyNodeAttribution(),
        reconciliation: SubagentReconciliationReport = SubagentReconciliationReport(),
        remediationPrompt: String? = nil
    ) {
        self.id = id
        self.parentId = parentId
        self.depth = depth
        self.kind = kind
        self.sessionId = sessionId
        self.agentType = agentType
        self.label = label
        self.taskSnippet = taskSnippet
        self.status = status
        self.phase = phase
        self.health = health
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.errorCount = errorCount
        self.touchedFiles = touchedFiles
        self.conflictingFiles = conflictingFiles
        self.stalledDetail = stalledDetail
        self.attribution = attribution
        self.reconciliation = reconciliation
        self.remediationPrompt = remediationPrompt
    }

    private enum CodingKeys: String, CodingKey {
        case id, parentId, depth, kind, sessionId, agentType, label, taskSnippet
        case status, phase, health, startedAt, endedAt, errorCount
        case touchedFiles, conflictingFiles, stalledDetail, attribution, reconciliation, remediationPrompt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        parentId = container.tolerant(String.self, forKey: .parentId)
        depth = container.tolerant(Int.self, forKey: .depth) ?? 0
        kind = container.tolerant(AgentTopologyNodeKind.self, forKey: .kind) ?? .worker
        sessionId = container.tolerant(String.self, forKey: .sessionId)
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "pi"
        label = container.tolerant(String.self, forKey: .label) ?? ""
        taskSnippet = container.tolerant(String.self, forKey: .taskSnippet)
        status = container.tolerant(AgentTopologyNodeStatus.self, forKey: .status) ?? .done
        phase = container.tolerant(EpisodePhase.self, forKey: .phase) ?? .exploring
        health = container.tolerant(HealthLevel.self, forKey: .health) ?? .healthy
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt)
        errorCount = container.tolerant(Int.self, forKey: .errorCount) ?? 0
        touchedFiles = container.lossyArray(String.self, forKey: .touchedFiles)
        conflictingFiles = container.lossyOptionalArray(String.self, forKey: .conflictingFiles)
        stalledDetail = container.tolerant(String.self, forKey: .stalledDetail)
        attribution = container.tolerant(AgentTopologyNodeAttribution.self, forKey: .attribution)
            ?? AgentTopologyNodeAttribution()
        reconciliation = container.tolerant(SubagentReconciliationReport.self, forKey: .reconciliation)
            ?? SubagentReconciliationReport()
        remediationPrompt = container.tolerant(String.self, forKey: .remediationPrompt)
    }
}

public struct AgentTopologySummary: Codable, Equatable, Sendable {
    public let totalNodes: Int
    public let maxDepth: Int
    public let runningNodes: Int
    public let stalledNodes: Int
    public let discrepancyNodes: Int
    public let criticalPathNodeIds: [String]
    public let criticalPathMs: Double
    public let bottleneckNodeId: String?
    public let bottleneckSummary: String?

    public init(
        totalNodes: Int = 0,
        maxDepth: Int = 0,
        runningNodes: Int = 0,
        stalledNodes: Int = 0,
        discrepancyNodes: Int = 0,
        criticalPathNodeIds: [String] = [],
        criticalPathMs: Double = 0,
        bottleneckNodeId: String? = nil,
        bottleneckSummary: String? = nil
    ) {
        self.totalNodes = totalNodes
        self.maxDepth = maxDepth
        self.runningNodes = runningNodes
        self.stalledNodes = stalledNodes
        self.discrepancyNodes = discrepancyNodes
        self.criticalPathNodeIds = criticalPathNodeIds
        self.criticalPathMs = criticalPathMs
        self.bottleneckNodeId = bottleneckNodeId
        self.bottleneckSummary = bottleneckSummary
    }

    private enum CodingKeys: String, CodingKey {
        case totalNodes, maxDepth, runningNodes, stalledNodes, discrepancyNodes
        case criticalPathNodeIds, criticalPathMs, bottleneckNodeId, bottleneckSummary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalNodes = container.tolerant(Int.self, forKey: .totalNodes) ?? 0
        maxDepth = container.tolerant(Int.self, forKey: .maxDepth) ?? 0
        runningNodes = container.tolerant(Int.self, forKey: .runningNodes) ?? 0
        stalledNodes = container.tolerant(Int.self, forKey: .stalledNodes) ?? 0
        discrepancyNodes = container.tolerant(Int.self, forKey: .discrepancyNodes) ?? 0
        criticalPathNodeIds = container.lossyArray(String.self, forKey: .criticalPathNodeIds)
        criticalPathMs = container.tolerant(Double.self, forKey: .criticalPathMs) ?? 0
        bottleneckNodeId = container.tolerant(String.self, forKey: .bottleneckNodeId)
        bottleneckSummary = container.tolerant(String.self, forKey: .bottleneckSummary)
    }
}

public struct AgentTopologyTree: Codable, Equatable, Sendable {
    public let waveId: String
    public let rootNodeId: String
    public let nodes: [AgentTopologyNode]
    public let summary: AgentTopologySummary

    public init(
        waveId: String = "",
        rootNodeId: String = "",
        nodes: [AgentTopologyNode] = [],
        summary: AgentTopologySummary = AgentTopologySummary()
    ) {
        self.waveId = waveId
        self.rootNodeId = rootNodeId
        self.nodes = nodes
        self.summary = summary
    }

    private enum CodingKeys: String, CodingKey {
        case waveId, rootNodeId, nodes, summary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        waveId = container.tolerant(String.self, forKey: .waveId) ?? ""
        rootNodeId = container.tolerant(String.self, forKey: .rootNodeId) ?? ""
        nodes = container.lossyArray(AgentTopologyNode.self, forKey: .nodes)
        summary = container.tolerant(AgentTopologySummary.self, forKey: .summary) ?? AgentTopologySummary()
    }
}

// ============================================================================
// Context Ablation & Session Hygiene Audit (Milestone 6.5)
// ============================================================================

/// 免疫追溯用户反馈类型（对齐 TS ImmuneUserFeedback，含未知值兜底）。
public enum ImmuneUserFeedback: Codable, Equatable, Hashable, Sendable {
    case none
    case helpful
    case falsePositive
    case snoozed
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "none": self = .none
        case "helpful": self = .helpful
        case "false_positive": self = .falsePositive
        case "snoozed": self = .snoozed
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .none: return "none"
        case .helpful: return "helpful"
        case .falsePositive: return "false_positive"
        case .snoozed: return "snoozed"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .none: return "未反馈"
        case .helpful: return "有帮助"
        case .falsePositive: return "误报"
        case .snoozed: return "已暂缓"
        case .unknown(let raw): return raw.isEmpty ? "未知" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ImmuneUserFeedback(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 免疫追溯反事实结算状态（对齐 TS ImmuneCounterfactualStatus，含未知值兜底）。
public enum ImmuneCounterfactualStatus: Codable, Equatable, Hashable, Sendable {
    case pending
    case confirmedWaste
    case selfRecovered
    case inconclusive
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "pending": self = .pending
        case "confirmed_waste": self = .confirmedWaste
        case "self_recovered": self = .selfRecovered
        case "inconclusive": self = .inconclusive
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .pending: return "pending"
        case .confirmedWaste: return "confirmed_waste"
        case .selfRecovered: return "self_recovered"
        case .inconclusive: return "inconclusive"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .pending: return "待结算"
        case .confirmedWaste: return "确认浪费"
        case .selfRecovered: return "自行恢复"
        case .inconclusive: return "结论未定"
        case .unknown(let raw): return raw.isEmpty ? "未知" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ImmuneCounterfactualStatus(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 上下文资产形态分类（对齐 TS ContextAssetKind）。
public enum ContextAssetKind: Codable, Equatable, Hashable, Sendable {
    case skill
    case instructionDoc
    case ruleFile
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "skill": self = .skill
        case "instruction_doc": self = .instructionDoc
        case "rule_file": self = .ruleFile
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .skill: return "skill"
        case .instructionDoc: return "instruction_doc"
        case .ruleFile: return "rule_file"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .skill: return "Skill"
        case .instructionDoc: return "指令文档"
        case .ruleFile: return "规则文件"
        case .unknown(let raw): return raw.isEmpty ? "未知类型" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ContextAssetKind(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 上下文资产作用域（对齐 TS ContextAssetScope）。
public enum ContextAssetScope: Codable, Equatable, Hashable, Sendable {
    case global
    case project
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "global": self = .global
        case "project": self = .project
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .global: return "global"
        case .project: return "project"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .global: return "全局"
        case .project: return "项目"
        case .unknown(let raw): return raw.isEmpty ? "未知" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ContextAssetScope(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 上下文消融诊断结论（对齐 TS ContextAblationVerdict）。
public enum ContextAblationVerdict: Codable, Equatable, Hashable, Sendable {
    case active
    case zombieUnused
    case mechanicalCandidate
    case lowUsage
    case archived
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "active": self = .active
        case "zombie_unused": self = .zombieUnused
        case "mechanical_candidate": self = .mechanicalCandidate
        case "low_usage": self = .lowUsage
        case "archived": self = .archived
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .active: return "active"
        case .zombieUnused: return "zombie_unused"
        case .mechanicalCandidate: return "mechanical_candidate"
        case .lowUsage: return "low_usage"
        case .archived: return "archived"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .active: return "正常使用"
        case .zombieUnused: return "0 读取僵尸"
        case .mechanicalCandidate: return "可转为拦截规则"
        case .lowUsage: return "低频使用"
        case .archived: return "已归档"
        case .unknown(let raw): return raw.isEmpty ? "未知状态" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ContextAblationVerdict(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 可机械化条文的建议形态分类（对齐 TS MechanicalGuardSuggestionKind）。
public enum MechanicalGuardSuggestionKind: Codable, Equatable, Hashable, Sendable {
    case commandGuard
    case codeRule
    case deliveryContract
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "command_guard": self = .commandGuard
        case "code_rule": self = .codeRule
        case "delivery_contract": self = .deliveryContract
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .commandGuard: return "command_guard"
        case .codeRule: return "code_rule"
        case .deliveryContract: return "delivery_contract"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .commandGuard: return "命令拦截规则"
        case .codeRule: return "代码检查规则"
        case .deliveryContract: return "提交前检查"
        case .unknown(let raw): return raw.isEmpty ? "未知形态" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = MechanicalGuardSuggestionKind(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 正文中识别出的可机械化条文候选（对齐 TS MechanicalRuleCandidate）。
public struct MechanicalRuleCandidate: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let lineExcerpt: String
    public let suggestedGuardKind: MechanicalGuardSuggestionKind
    public let reason: String

    public var id: String {
        "\(suggestedGuardKind.rawValue)::\(lineExcerpt)::\(reason)"
    }

    public init(
        lineExcerpt: String = "",
        suggestedGuardKind: MechanicalGuardSuggestionKind = .commandGuard,
        reason: String = ""
    ) {
        self.lineExcerpt = lineExcerpt
        self.suggestedGuardKind = suggestedGuardKind
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey {
        case lineExcerpt, suggestedGuardKind, reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        lineExcerpt = container.tolerant(String.self, forKey: .lineExcerpt) ?? ""
        suggestedGuardKind = container.tolerant(MechanicalGuardSuggestionKind.self, forKey: .suggestedGuardKind) ?? .unknown("")
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
    }
}

/// 常驻上下文文件中的失效路径或脚本引用（对齐 TS DeadContextReference）。
public struct DeadContextReference: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let kind: String // "file_path" | "script_command"
    public let rawText: String
    public let line: Int
    public let reason: String

    public var id: String {
        "\(kind)::\(line)::\(rawText)"
    }

    public init(
        kind: String = "file_path",
        rawText: String = "",
        line: Int = 0,
        reason: String = ""
    ) {
        self.kind = kind
        self.rawText = rawText
        self.line = line
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey {
        case kind, rawText, line, reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = container.tolerant(String.self, forKey: .kind) ?? "file_path"
        rawText = container.tolerant(String.self, forKey: .rawText) ?? ""
        line = container.tolerant(Int.self, forKey: .line) ?? 0
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
    }
}

/// 单项上下文资产的消融体检详情（对齐 TS ContextAssetAuditItem）。
public struct ContextAssetAuditItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let path: String
    public let kind: ContextAssetKind
    public let scope: ContextAssetScope
    public let hostSource: String
    public let byteSize: Int
    public let estimatedTokens: Int
    public let alwaysInPrompt: Bool
    public let indexEstimatedTokens: Int
    public let openCount30d: Int
    public let lastOpenedAt: Double?
    public let verdict: ContextAblationVerdict
    public let canArchive: Bool
    public let archivedAt: Double?
    public let originalPath: String?
    public let mechanicalCandidates: [MechanicalRuleCandidate]
    public let recommendation: String
    public let isSymlink: Bool?
    public let mountCount: Int?
    public let mountedPaths: [String]?
    public let canonicalSourcePath: String?
    public let deadReferences: [DeadContextReference]?

    public init(
        id: String = "",
        name: String = "",
        path: String = "",
        kind: ContextAssetKind = .skill,
        scope: ContextAssetScope = .global,
        hostSource: String = "",
        byteSize: Int = 0,
        estimatedTokens: Int = 0,
        alwaysInPrompt: Bool = false,
        indexEstimatedTokens: Int = 0,
        openCount30d: Int = 0,
        lastOpenedAt: Double? = nil,
        verdict: ContextAblationVerdict = .active,
        canArchive: Bool = false,
        archivedAt: Double? = nil,
        originalPath: String? = nil,
        mechanicalCandidates: [MechanicalRuleCandidate] = [],
        recommendation: String = "",
        isSymlink: Bool? = nil,
        mountCount: Int? = nil,
        mountedPaths: [String]? = nil,
        canonicalSourcePath: String? = nil,
        deadReferences: [DeadContextReference]? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.kind = kind
        self.scope = scope
        self.hostSource = hostSource
        self.byteSize = byteSize
        self.estimatedTokens = estimatedTokens
        self.alwaysInPrompt = alwaysInPrompt
        self.indexEstimatedTokens = indexEstimatedTokens
        self.openCount30d = openCount30d
        self.lastOpenedAt = lastOpenedAt
        self.verdict = verdict
        self.canArchive = canArchive
        self.archivedAt = archivedAt
        self.originalPath = originalPath
        self.mechanicalCandidates = mechanicalCandidates
        self.recommendation = recommendation
        self.isSymlink = isSymlink
        self.mountCount = mountCount
        self.mountedPaths = mountedPaths
        self.canonicalSourcePath = canonicalSourcePath
        self.deadReferences = deadReferences
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, path, kind, scope, hostSource
        case byteSize, estimatedTokens, alwaysInPrompt, indexEstimatedTokens
        case openCount30d, lastOpenedAt, verdict, canArchive
        case archivedAt, originalPath, mechanicalCandidates, recommendation
        case isSymlink, mountCount, mountedPaths, canonicalSourcePath, deadReferences
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        name = container.tolerant(String.self, forKey: .name) ?? ""
        path = container.tolerant(String.self, forKey: .path) ?? ""
        kind = container.tolerant(ContextAssetKind.self, forKey: .kind) ?? .unknown("")
        scope = container.tolerant(ContextAssetScope.self, forKey: .scope) ?? .unknown("")
        hostSource = container.tolerant(String.self, forKey: .hostSource) ?? ""
        byteSize = container.tolerant(Int.self, forKey: .byteSize) ?? 0
        estimatedTokens = container.tolerant(Int.self, forKey: .estimatedTokens) ?? 0
        alwaysInPrompt = container.tolerant(Bool.self, forKey: .alwaysInPrompt) ?? false
        indexEstimatedTokens = container.tolerant(Int.self, forKey: .indexEstimatedTokens) ?? 0
        openCount30d = container.tolerant(Int.self, forKey: .openCount30d) ?? 0
        lastOpenedAt = container.tolerant(Double.self, forKey: .lastOpenedAt)
        verdict = container.tolerant(ContextAblationVerdict.self, forKey: .verdict) ?? .unknown("")
        canArchive = container.tolerant(Bool.self, forKey: .canArchive) ?? false
        archivedAt = container.tolerant(Double.self, forKey: .archivedAt)
        originalPath = container.tolerant(String.self, forKey: .originalPath)
        mechanicalCandidates = container.lossyArray(MechanicalRuleCandidate.self, forKey: .mechanicalCandidates)
        recommendation = container.tolerant(String.self, forKey: .recommendation) ?? ""
        isSymlink = container.tolerant(Bool.self, forKey: .isSymlink)
        mountCount = container.tolerant(Int.self, forKey: .mountCount)
        mountedPaths = container.lossyOptionalArray(String.self, forKey: .mountedPaths)
        canonicalSourcePath = container.tolerant(String.self, forKey: .canonicalSourcePath)
        deadReferences = container.lossyOptionalArray(DeadContextReference.self, forKey: .deadReferences)
    }
}

/// 全盘上下文消融体检快照（对齐 TS ContextAblationSnapshot）。
public struct ContextAblationSnapshot: Codable, Equatable, Sendable {
    public let scannedAt: Double
    public let windowDays: Int
    public let scannedSessionsCount: Int
    public let totalAssets: Int
    public let totalAlwaysInPromptTokens: Int
    public let zombieCount: Int
    public let zombieEstimatedTokens: Int
    public let mechanicalCandidateCount: Int
    public let mechanicalFileCount: Int?
    public let archivedCount: Int
    public let deadRefCount: Int?
    public let items: [ContextAssetAuditItem]
    public let ablationPrompt: String

    public var resolvedMechanicalFileCount: Int {
        if let mechanicalFileCount {
            return max(0, mechanicalFileCount)
        }
        return items.filter { $0.verdict != .archived && !$0.mechanicalCandidates.isEmpty }.count
    }

    public var resolvedDeadRefCount: Int {
        if let deadRefCount {
            return max(0, deadRefCount)
        }
        return items.reduce(into: 0) { sum, item in
            if item.verdict != .archived {
                sum += item.deadReferences?.count ?? 0
            }
        }
    }

    public init(
        scannedAt: Double = 0,
        windowDays: Int = 30,
        scannedSessionsCount: Int = 0,
        totalAssets: Int = 0,
        totalAlwaysInPromptTokens: Int = 0,
        zombieCount: Int = 0,
        zombieEstimatedTokens: Int = 0,
        mechanicalCandidateCount: Int = 0,
        mechanicalFileCount: Int? = nil,
        archivedCount: Int = 0,
        deadRefCount: Int? = nil,
        items: [ContextAssetAuditItem] = [],
        ablationPrompt: String = ""
    ) {
        self.scannedAt = scannedAt
        self.windowDays = windowDays
        self.scannedSessionsCount = scannedSessionsCount
        self.totalAssets = totalAssets
        self.totalAlwaysInPromptTokens = totalAlwaysInPromptTokens
        self.zombieCount = zombieCount
        self.zombieEstimatedTokens = zombieEstimatedTokens
        self.mechanicalCandidateCount = mechanicalCandidateCount
        self.mechanicalFileCount = mechanicalFileCount
        self.archivedCount = archivedCount
        self.deadRefCount = deadRefCount
        self.items = items
        self.ablationPrompt = ablationPrompt
    }

    private enum CodingKeys: String, CodingKey {
        case scannedAt, windowDays, scannedSessionsCount, totalAssets
        case totalAlwaysInPromptTokens, zombieCount, zombieEstimatedTokens
        case mechanicalCandidateCount, mechanicalFileCount, archivedCount, deadRefCount, items, ablationPrompt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        scannedAt = container.tolerant(Double.self, forKey: .scannedAt) ?? 0
        windowDays = container.tolerant(Int.self, forKey: .windowDays) ?? 30
        scannedSessionsCount = container.tolerant(Int.self, forKey: .scannedSessionsCount) ?? 0
        totalAssets = container.tolerant(Int.self, forKey: .totalAssets) ?? 0
        totalAlwaysInPromptTokens = container.tolerant(Int.self, forKey: .totalAlwaysInPromptTokens) ?? 0
        zombieCount = container.tolerant(Int.self, forKey: .zombieCount) ?? 0
        zombieEstimatedTokens = container.tolerant(Int.self, forKey: .zombieEstimatedTokens) ?? 0
        mechanicalCandidateCount = container.tolerant(Int.self, forKey: .mechanicalCandidateCount) ?? 0
        mechanicalFileCount = container.tolerant(Int.self, forKey: .mechanicalFileCount)
        archivedCount = container.tolerant(Int.self, forKey: .archivedCount) ?? 0
        deadRefCount = container.tolerant(Int.self, forKey: .deadRefCount)
        items = container.lossyArray(ContextAssetAuditItem.self, forKey: .items)
        ablationPrompt = container.tolerant(String.self, forKey: .ablationPrompt) ?? ""
    }
}

/// 消融可逆归档 / 还原动作回执（对齐 TS ContextAblationActionResult）。
public struct ContextAblationActionResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let action: String
    public let assetId: String
    public let archivePath: String?
    public let restoredPath: String?
    public let error: String?
    public let snapshot: ContextAblationSnapshot?

    public init(
        ok: Bool = false,
        action: String = "archive",
        assetId: String = "",
        archivePath: String? = nil,
        restoredPath: String? = nil,
        error: String? = nil,
        snapshot: ContextAblationSnapshot? = nil
    ) {
        self.ok = ok
        self.action = action
        self.assetId = assetId
        self.archivePath = archivePath
        self.restoredPath = restoredPath
        self.error = error
        self.snapshot = snapshot
    }

    private enum CodingKeys: String, CodingKey {
        case ok, action, assetId, archivePath, restoredPath, error, snapshot
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        action = container.tolerant(String.self, forKey: .action) ?? "archive"
        assetId = container.tolerant(String.self, forKey: .assetId) ?? ""
        archivePath = container.tolerant(String.self, forKey: .archivePath)
        restoredPath = container.tolerant(String.self, forKey: .restoredPath)
        error = container.tolerant(String.self, forKey: .error)
        snapshot = container.tolerant(ContextAblationSnapshot.self, forKey: .snapshot)
    }
}

/// 会话级换窗 / 压缩建议分级（对齐 TS HygieneGuidanceTier）。
public enum HygieneGuidanceTier: Codable, Equatable, Hashable, Sendable {
    case compactRecoverable
    case rolloverRecommended
    case urgentRollover
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "compact_recoverable": self = .compactRecoverable
        case "rollover_recommended": self = .rolloverRecommended
        case "urgent_rollover": self = .urgentRollover
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .compactRecoverable: return "compact_recoverable"
        case .rolloverRecommended: return "rollover_recommended"
        case .urgentRollover: return "urgent_rollover"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .compactRecoverable: return "建议 /compact"
        case .rolloverRecommended: return "建议开新窗"
        case .urgentRollover: return "立即开新窗"
        case .unknown(let raw): return raw.isEmpty ? "未知级别" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HygieneGuidanceTier(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 会话级换窗审计事后转归结果（对齐 TS HygieneSessionOutcome）。
public enum HygieneSessionOutcome: Codable, Equatable, Hashable, Sendable {
    case adoptedCompacted
    case adoptedRolledOver
    case ignoredDegraded
    case ignoredRecovered
    case falsePositive
    case pending
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "adopted_compacted": self = .adoptedCompacted
        case "adopted_rolled_over": self = .adoptedRolledOver
        case "ignored_degraded": self = .ignoredDegraded
        case "ignored_recovered": self = .ignoredRecovered
        case "false_positive": self = .falsePositive
        case "pending": self = .pending
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .adoptedCompacted: return "adopted_compacted"
        case .adoptedRolledOver: return "adopted_rolled_over"
        case .ignoredDegraded: return "ignored_degraded"
        case .ignoredRecovered: return "ignored_recovered"
        case .falsePositive: return "false_positive"
        case .pending: return "pending"
        case .unknown(let raw): return raw
        }
    }

    public var displayLabel: String {
        switch self {
        case .adoptedCompacted: return "已采纳压缩"
        case .adoptedRolledOver: return "已切新窗"
        case .ignoredDegraded: return "忽略后变慢"
        case .ignoredRecovered: return "忽略后平稳"
        case .falsePositive: return "已标误报"
        case .pending: return "观察中"
        case .unknown(let raw): return raw.isEmpty ? "未知结果" : raw
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HygieneSessionOutcome(rawValue: raw)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// 单会话内单次换窗 / 压缩提示事件（对齐 TS SessionHygieneAuditEvent）。
public struct SessionHygieneAuditEvent: Codable, Equatable, Identifiable, Sendable {
    public var id: String { traceId }

    public let traceId: String
    public let timestamp: Double
    public let tier: HygieneGuidanceTier
    public let primaryReason: String
    public let summary: String
    public let contextFillRatio: Double?
    public let compactionCount: Int?
    public let recentMedianLatencyMs: Double?
    public let activeWindowImageCount: Int?
    public let userFeedback: ImmuneUserFeedback
    public let counterfactualStatus: ImmuneCounterfactualStatus
    public let extraWastedMs: Double?
    public let note: String?

    public init(
        traceId: String = "",
        timestamp: Double = 0,
        tier: HygieneGuidanceTier = .rolloverRecommended,
        primaryReason: String = "",
        summary: String = "",
        contextFillRatio: Double? = nil,
        compactionCount: Int? = nil,
        recentMedianLatencyMs: Double? = nil,
        activeWindowImageCount: Int? = nil,
        userFeedback: ImmuneUserFeedback = .none,
        counterfactualStatus: ImmuneCounterfactualStatus = .pending,
        extraWastedMs: Double? = nil,
        note: String? = nil
    ) {
        self.traceId = traceId
        self.timestamp = timestamp
        self.tier = tier
        self.primaryReason = primaryReason
        self.summary = summary
        self.contextFillRatio = contextFillRatio
        self.compactionCount = compactionCount
        self.recentMedianLatencyMs = recentMedianLatencyMs
        self.activeWindowImageCount = activeWindowImageCount
        self.userFeedback = userFeedback
        self.counterfactualStatus = counterfactualStatus
        self.extraWastedMs = extraWastedMs
        self.note = note
    }

    private enum CodingKeys: String, CodingKey {
        case traceId, timestamp, tier, primaryReason, summary
        case contextFillRatio, compactionCount, recentMedianLatencyMs, activeWindowImageCount
        case userFeedback, counterfactualStatus, extraWastedMs, note
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        traceId = container.tolerant(String.self, forKey: .traceId) ?? UUID().uuidString
        timestamp = container.tolerant(Double.self, forKey: .timestamp) ?? 0
        tier = container.tolerant(HygieneGuidanceTier.self, forKey: .tier) ?? .unknown("")
        primaryReason = container.tolerant(String.self, forKey: .primaryReason) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        contextFillRatio = container.tolerant(Double.self, forKey: .contextFillRatio)
        compactionCount = container.tolerant(Int.self, forKey: .compactionCount)
        recentMedianLatencyMs = container.tolerant(Double.self, forKey: .recentMedianLatencyMs)
        activeWindowImageCount = container.tolerant(Int.self, forKey: .activeWindowImageCount)
        userFeedback = container.tolerant(ImmuneUserFeedback.self, forKey: .userFeedback) ?? .none
        counterfactualStatus = container.tolerant(ImmuneCounterfactualStatus.self, forKey: .counterfactualStatus) ?? .pending
        extraWastedMs = container.tolerant(Double.self, forKey: .extraWastedMs)
        note = container.tolerant(String.self, forKey: .note)
    }
}

/// 按会话聚合的换窗 / 压缩审计行（对齐 TS SessionHygieneAuditRow）。
public struct SessionHygieneAuditRow: Codable, Equatable, Identifiable, Sendable {
    public var id: String { sessionId }

    public let sessionId: String
    public let projectKey: String
    public let agent: String
    public let firstAlertAt: Double
    public let lastAlertAt: Double
    public let totalAlerts: Int
    public let compactSuggestedCount: Int
    public let rolloverSuggestedCount: Int
    public let urgentRolloverCount: Int
    public let latestTier: HygieneGuidanceTier
    public let outcome: HygieneSessionOutcome
    public let outcomeSummary: String
    public let peakContextFillRatio: Double?
    public let peakLatencyMs: Double?
    public let falsePositiveCount: Int
    public let events: [SessionHygieneAuditEvent]

    public init(
        sessionId: String = "",
        projectKey: String = "",
        agent: String = "",
        firstAlertAt: Double = 0,
        lastAlertAt: Double = 0,
        totalAlerts: Int = 0,
        compactSuggestedCount: Int = 0,
        rolloverSuggestedCount: Int = 0,
        urgentRolloverCount: Int = 0,
        latestTier: HygieneGuidanceTier = .rolloverRecommended,
        outcome: HygieneSessionOutcome = .pending,
        outcomeSummary: String = "",
        peakContextFillRatio: Double? = nil,
        peakLatencyMs: Double? = nil,
        falsePositiveCount: Int = 0,
        events: [SessionHygieneAuditEvent] = []
    ) {
        self.sessionId = sessionId
        self.projectKey = projectKey
        self.agent = agent
        self.firstAlertAt = firstAlertAt
        self.lastAlertAt = lastAlertAt
        self.totalAlerts = totalAlerts
        self.compactSuggestedCount = compactSuggestedCount
        self.rolloverSuggestedCount = rolloverSuggestedCount
        self.urgentRolloverCount = urgentRolloverCount
        self.latestTier = latestTier
        self.outcome = outcome
        self.outcomeSummary = outcomeSummary
        self.peakContextFillRatio = peakContextFillRatio
        self.peakLatencyMs = peakLatencyMs
        self.falsePositiveCount = falsePositiveCount
        self.events = events
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, projectKey, agent, firstAlertAt, lastAlertAt
        case totalAlerts, compactSuggestedCount, rolloverSuggestedCount, urgentRolloverCount
        case latestTier, outcome, outcomeSummary
        case peakContextFillRatio, peakLatencyMs, falsePositiveCount, events
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? UUID().uuidString
        projectKey = container.tolerant(String.self, forKey: .projectKey) ?? ""
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        firstAlertAt = container.tolerant(Double.self, forKey: .firstAlertAt) ?? 0
        lastAlertAt = container.tolerant(Double.self, forKey: .lastAlertAt) ?? 0
        totalAlerts = container.tolerant(Int.self, forKey: .totalAlerts) ?? 0
        compactSuggestedCount = container.tolerant(Int.self, forKey: .compactSuggestedCount) ?? 0
        rolloverSuggestedCount = container.tolerant(Int.self, forKey: .rolloverSuggestedCount) ?? 0
        urgentRolloverCount = container.tolerant(Int.self, forKey: .urgentRolloverCount) ?? 0
        latestTier = container.tolerant(HygieneGuidanceTier.self, forKey: .latestTier) ?? .unknown("")
        outcome = container.tolerant(HygieneSessionOutcome.self, forKey: .outcome) ?? .unknown("")
        outcomeSummary = container.tolerant(String.self, forKey: .outcomeSummary) ?? ""
        peakContextFillRatio = container.tolerant(Double.self, forKey: .peakContextFillRatio)
        peakLatencyMs = container.tolerant(Double.self, forKey: .peakLatencyMs)
        falsePositiveCount = container.tolerant(Int.self, forKey: .falsePositiveCount) ?? 0
        events = container.lossyArray(SessionHygieneAuditEvent.self, forKey: .events)
    }
}

/// 会话维度换窗审计总览快照（对齐 TS SessionHygieneAuditSnapshot）。
public struct SessionHygieneAuditSnapshot: Codable, Equatable, Sendable {
    public let generatedAt: Double
    public let sinceDays: Int
    public let totalSessions: Int
    public let totalAlerts: Int
    public let adoptedCount: Int
    public let ignoredDegradedCount: Int
    public let ignoredRecoveredCount: Int
    public let falsePositiveCount: Int
    public let adoptionRate: Double?
    public let falsePositiveRate: Double?
    public let sessions: [SessionHygieneAuditRow]

    public init(
        generatedAt: Double = 0,
        sinceDays: Int = 14,
        totalSessions: Int = 0,
        totalAlerts: Int = 0,
        adoptedCount: Int = 0,
        ignoredDegradedCount: Int = 0,
        ignoredRecoveredCount: Int = 0,
        falsePositiveCount: Int = 0,
        adoptionRate: Double? = nil,
        falsePositiveRate: Double? = nil,
        sessions: [SessionHygieneAuditRow] = []
    ) {
        self.generatedAt = generatedAt
        self.sinceDays = sinceDays
        self.totalSessions = totalSessions
        self.totalAlerts = totalAlerts
        self.adoptedCount = adoptedCount
        self.ignoredDegradedCount = ignoredDegradedCount
        self.ignoredRecoveredCount = ignoredRecoveredCount
        self.falsePositiveCount = falsePositiveCount
        self.adoptionRate = adoptionRate
        self.falsePositiveRate = falsePositiveRate
        self.sessions = sessions
    }

    private enum CodingKeys: String, CodingKey {
        case generatedAt, sinceDays, totalSessions, totalAlerts
        case adoptedCount, ignoredDegradedCount, ignoredRecoveredCount, falsePositiveCount
        case adoptionRate, falsePositiveRate, sessions
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        sinceDays = container.tolerant(Int.self, forKey: .sinceDays) ?? 14
        totalSessions = container.tolerant(Int.self, forKey: .totalSessions) ?? 0
        totalAlerts = container.tolerant(Int.self, forKey: .totalAlerts) ?? 0
        adoptedCount = container.tolerant(Int.self, forKey: .adoptedCount) ?? 0
        ignoredDegradedCount = container.tolerant(Int.self, forKey: .ignoredDegradedCount) ?? 0
        ignoredRecoveredCount = container.tolerant(Int.self, forKey: .ignoredRecoveredCount) ?? 0
        falsePositiveCount = container.tolerant(Int.self, forKey: .falsePositiveCount) ?? 0
        adoptionRate = container.tolerant(Double.self, forKey: .adoptionRate)
        falsePositiveRate = container.tolerant(Double.self, forKey: .falsePositiveRate)
        sessions = container.lossyArray(SessionHygieneAuditRow.self, forKey: .sessions)
    }
}

/// 静默风险与 20/80 重点复核单条发现（0-Token 确定性事实，对齐 src/domain/types.ts SilentRiskFinding）。
public struct SilentRiskFinding: Codable, Equatable, Sendable, Identifiable {
    public let code: String
    public let severity: String // "high" | "medium"
    public let filePath: String
    public let line: Int?
    public let label: String
    public let detail: String
    public let snippet: String?

    public var id: String { "\(filePath)#\(code)#\(line ?? 0)" }
    public var isHigh: Bool { severity == "high" }
    public var isUnverifiedOnlyCode: Bool { code == "unverified_source_mutation" }
    public var isAdvisoryBuildConfigOnly: Bool {
        code == "config_or_guard_modified" && severity != "high" && label == "修改构建或配置"
    }
    public var isSyntaxOrDowngrade: Bool { code == "config_syntax_or_downgrade" }
    public var isUnsolicitedMarkdown: Bool { code == "unsolicited_markdown_added" }
    public var isInstructionBloatEdit: Bool { code == "instruction_bloat_edit" }

    /// 面向展示的安全标签：服务端 label 缺失时按已知风险码回落，遇到未知未来风险码亦不崩溃。
    public var displayLabel: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        switch code {
        case "unsolicited_markdown_added":
            return "未请求文档"
        case "instruction_bloat_edit":
            return "常驻规则膨胀"
        default:
            return code.isEmpty ? "静默风险" : code
        }
    }

    public init(
        code: String,
        severity: String,
        filePath: String,
        line: Int? = nil,
        label: String,
        detail: String,
        snippet: String? = nil
    ) {
        self.code = code
        self.severity = severity
        self.filePath = filePath
        self.line = line
        self.label = label
        self.detail = detail
        self.snippet = snippet
    }

    private enum CodingKeys: String, CodingKey {
        case code, severity, filePath, line, label, detail, snippet
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        code = container.tolerant(String.self, forKey: .code) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "medium"
        filePath = container.tolerant(String.self, forKey: .filePath) ?? ""
        line = container.tolerant(Int.self, forKey: .line)
        label = container.tolerant(String.self, forKey: .label) ?? ""
        detail = container.tolerant(String.self, forKey: .detail) ?? ""
        snippet = container.tolerant(String.self, forKey: .snippet)
    }
}

/// 静默风险与 20/80 重点复核报告（0-Token 确定性，随 WorkWave 下发）。
public struct SilentRiskReport: Codable, Equatable, Sendable {
    public let findings: [SilentRiskFinding]
    public let highCount: Int
    public let mediumCount: Int
    public let focusReviewFiles: [String]
    public let summary: String

    public var hasFindings: Bool { !findings.isEmpty }
    public var hasHighRisk: Bool { highCount > 0 }
    /// 过滤掉纯「改后未验证」提示后的实质代码/配置风险。
    public var substantiveFindings: [SilentRiskFinding] {
        findings.filter { !$0.isUnverifiedOnlyCode }
    }
    /// 是否存在高危风险或任一实质性代码/配置静默风险。
    public var hasSubstantiveRisk: Bool {
        hasHighRisk || !substantiveFindings.isEmpty
    }

    /// 结合交付验证结果判定是否存在仍应阻断绿标/弹出修复入口的实质性静默风险。
    /// 已实测通过时放行纯「改后未验证」提示与非高危普通构建/运行配置修改（「修改构建或配置」）；
    /// 安全门禁配置（「修改门禁或环境配置」）、语法损坏/降级、密钥泄露及所有代码隐患仍保持阻断。
    public func hasBlockingSubstantiveRisk(verifiedPass: Bool) -> Bool {
        guard verifiedPass else {
            return hasSubstantiveRisk
        }
        let blockingFindings = findings.filter { !$0.isUnverifiedOnlyCode && !$0.isAdvisoryBuildConfigOnly }
        return hasHighRisk || !blockingFindings.isEmpty
    }

    public init(
        findings: [SilentRiskFinding] = [],
        highCount: Int = 0,
        mediumCount: Int = 0,
        focusReviewFiles: [String] = [],
        summary: String = ""
    ) {
        self.findings = findings
        self.highCount = highCount
        self.mediumCount = mediumCount
        self.focusReviewFiles = focusReviewFiles
        self.summary = summary
    }

    private enum CodingKeys: String, CodingKey {
        case findings, highCount, mediumCount, focusReviewFiles, summary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        findings = container.tolerant([SilentRiskFinding].self, forKey: .findings) ?? []
        highCount = container.tolerant(Int.self, forKey: .highCount) ?? 0
        mediumCount = container.tolerant(Int.self, forKey: .mediumCount) ?? 0
        focusReviewFiles = container.tolerant([String].self, forKey: .focusReviewFiles) ?? []
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
    }
}

/// v1.4 声明式仓库规则 / 红线违约条目（0-Token 确定性事实）。
public struct PolicyViolationItem: Codable, Equatable, Sendable, Identifiable {
    public let ruleId: String
    /// "code" | "path" | "contract"
    public let kind: String
    /// "red" | "amber"
    public let severity: String
    public let filePath: String?
    public let line: Int?
    public let reason: String
    public let fixPrompt: String
    public let assetId: String?

    public var id: String {
        "\(ruleId):\(filePath ?? ""):\(line ?? 0)"
    }

    public init(
        ruleId: String,
        kind: String = "code",
        severity: String = "red",
        filePath: String? = nil,
        line: Int? = nil,
        reason: String,
        fixPrompt: String,
        assetId: String? = nil
    ) {
        self.ruleId = ruleId
        self.kind = kind
        self.severity = severity
        self.filePath = filePath
        self.line = line
        self.reason = reason
        self.fixPrompt = fixPrompt
        self.assetId = assetId
    }

    private enum CodingKeys: String, CodingKey {
        case ruleId, kind, severity, filePath, line, reason, fixPrompt, assetId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ruleId = container.tolerant(String.self, forKey: .ruleId) ?? ""
        kind = container.tolerant(String.self, forKey: .kind) ?? "code"
        severity = container.tolerant(String.self, forKey: .severity) ?? "amber"
        filePath = container.tolerant(String.self, forKey: .filePath)
        line = container.tolerant(Int.self, forKey: .line)
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
        fixPrompt = container.tolerant(String.self, forKey: .fixPrompt) ?? ""
        assetId = container.tolerant(String.self, forKey: .assetId)
    }

    public var isRed: Bool { severity == "red" }

    public var locationLabel: String? {
        guard let raw = filePath?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        let base = raw.split(separator: "/").last.map(String.init) ?? raw
        guard !base.isEmpty else { return nil }
        if let line, line > 0 {
            return "\(base):\(line)"
        }
        return base
    }
}

/// 跨会话历史踩坑命中（从本地历史已解决报错中召回）。
public struct HistoricalTrapMatch: Codable, Equatable, Sendable {
    public let fingerprint: String
    public let projectName: String
    public let solvedAt: Double
    public let cmdPrefix: String
    public let errorSnippet: String
    public let fixSummary: String
    public let fixCommand: String?
    public let editedFiles: [String]?
    public let suggestionPrompt: String
    public let occurrenceCount: Int

    public init(
        fingerprint: String,
        projectName: String,
        solvedAt: Double,
        cmdPrefix: String,
        errorSnippet: String,
        fixSummary: String,
        fixCommand: String? = nil,
        editedFiles: [String]? = nil,
        suggestionPrompt: String,
        occurrenceCount: Int = 1
    ) {
        self.fingerprint = fingerprint
        self.projectName = projectName
        self.solvedAt = solvedAt
        self.cmdPrefix = cmdPrefix
        self.errorSnippet = errorSnippet
        self.fixSummary = fixSummary
        self.fixCommand = fixCommand
        self.editedFiles = editedFiles
        self.suggestionPrompt = suggestionPrompt
        self.occurrenceCount = occurrenceCount
    }

    private enum CodingKeys: String, CodingKey {
        case fingerprint, projectName, solvedAt, cmdPrefix, errorSnippet
        case fixSummary, fixCommand, editedFiles, suggestionPrompt, occurrenceCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        fingerprint = container.tolerant(String.self, forKey: .fingerprint) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        solvedAt = container.tolerant(Double.self, forKey: .solvedAt) ?? 0
        cmdPrefix = container.tolerant(String.self, forKey: .cmdPrefix) ?? ""
        errorSnippet = container.tolerant(String.self, forKey: .errorSnippet) ?? ""
        fixSummary = container.tolerant(String.self, forKey: .fixSummary) ?? ""
        fixCommand = container.tolerant(String.self, forKey: .fixCommand)
        editedFiles = container.tolerant([String].self, forKey: .editedFiles)
        suggestionPrompt = container.tolerant(String.self, forKey: .suggestionPrompt) ?? ""
        occurrenceCount = container.tolerant(Int.self, forKey: .occurrenceCount) ?? 1
    }

    public var shortSolvedDate: String {
        guard solvedAt > 0, solvedAt.isFinite else { return "" }
        let date = Date(timeIntervalSince1970: solvedAt / 1000.0)
        let components = Calendar.current.dateComponents([.month, .day], from: date)
        guard let month = components.month, let day = components.day else { return "" }
        return String(format: "%02d/%02d", month, day)
    }
}

/// v1.1 高精度运行期护栏告警（区分红灯主动打断 vs 琥珀色静默观察）。
public struct GuardrailAlert: Codable, Equatable, Sendable {
    public let code: String
    public let severity: String
    public let proactiveBanner: Bool
    public let reason: String
    public let steeringPrompt: String
    public let actionHint: String?
    public let commandKey: String?
    public let sessionId: String?
    public let pid: Int?

    public init(
        code: String,
        severity: String,
        proactiveBanner: Bool,
        reason: String,
        steeringPrompt: String,
        actionHint: String? = nil,
        commandKey: String? = nil,
        sessionId: String? = nil,
        pid: Int? = nil
    ) {
        self.code = code
        self.severity = severity
        self.proactiveBanner = proactiveBanner
        self.reason = reason
        self.steeringPrompt = steeringPrompt
        self.actionHint = actionHint
        self.commandKey = commandKey
        self.sessionId = sessionId
        self.pid = pid
    }

    private enum CodingKeys: String, CodingKey {
        case code, severity, proactiveBanner, reason, steeringPrompt, actionHint
        case commandKey, sessionId, pid
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        code = container.tolerant(String.self, forKey: .code) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "amber"
        proactiveBanner = container.tolerant(Bool.self, forKey: .proactiveBanner) ?? false
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
        steeringPrompt = container.tolerant(String.self, forKey: .steeringPrompt) ?? ""
        actionHint = container.tolerant(String.self, forKey: .actionHint)
        commandKey = container.tolerant(String.self, forKey: .commandKey)
        sessionId = container.tolerant(String.self, forKey: .sessionId)
        pid = container.tolerant(Int.self, forKey: .pid)
    }

    public var isRed: Bool { severity == "red" }
    public var isAmber: Bool { severity == "amber" }
    public var isFileConflict: Bool { code == "file_conflict" }
}

/// 0-Token 异常/静默停机归因（区分 LLM 空回早停 / 接口报错 / 截断 vs 用户中断）。
public struct StopAttribution: Codable, Equatable, Sendable {
    public let kind: String
    public let blame: String
    public let severity: String
    public let label: String
    public let reason: String
    public let resumePrompt: String?
    public let model: String?
    public let provider: String?
    public let stopReason: String?
    public let outputTokens: Int?
    public let totalTokens: Int?
    public let errorMessage: String?
    public let retryable: Bool?
    public let completedBeforeStop: Bool?
    public let irreversibleCommand: String?

    public init(
        kind: String,
        blame: String = "llm",
        severity: String = "amber",
        label: String,
        reason: String,
        resumePrompt: String? = nil,
        model: String? = nil,
        provider: String? = nil,
        stopReason: String? = nil,
        outputTokens: Int? = nil,
        totalTokens: Int? = nil,
        errorMessage: String? = nil,
        retryable: Bool? = nil,
        completedBeforeStop: Bool? = nil,
        irreversibleCommand: String? = nil
    ) {
        self.kind = kind
        self.blame = blame
        self.severity = severity
        self.label = label
        self.reason = reason
        self.resumePrompt = resumePrompt
        self.model = model
        self.provider = provider
        self.stopReason = stopReason
        self.outputTokens = outputTokens
        self.totalTokens = totalTokens
        self.errorMessage = errorMessage
        self.retryable = retryable
        self.completedBeforeStop = completedBeforeStop
        self.irreversibleCommand = irreversibleCommand
    }

    private enum CodingKeys: String, CodingKey {
        case kind, blame, severity, label, reason, resumePrompt
        case model, provider, stopReason, outputTokens, totalTokens, errorMessage, retryable
        case completedBeforeStop, irreversibleCommand
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = container.tolerant(String.self, forKey: .kind) ?? ""
        blame = container.tolerant(String.self, forKey: .blame) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "amber"
        label = container.tolerant(String.self, forKey: .label) ?? ""
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
        resumePrompt = container.tolerant(String.self, forKey: .resumePrompt)
        model = container.tolerant(String.self, forKey: .model)
        provider = container.tolerant(String.self, forKey: .provider)
        stopReason = container.tolerant(String.self, forKey: .stopReason)
        outputTokens = container.tolerant(Int.self, forKey: .outputTokens)
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens)
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
        retryable = container.tolerant(Bool.self, forKey: .retryable)
        completedBeforeStop = container.tolerant(Bool.self, forKey: .completedBeforeStop)
        irreversibleCommand = container.tolerant(String.self, forKey: .irreversibleCommand)
    }

    public var isLlmFault: Bool { blame == "llm" }
    public var isRed: Bool { severity == "red" }
    public var isCompletedBeforeStop: Bool { completedBeforeStop == true }
}

/// v1.2 并发文件撞车明细：记录同一工作区 / 波次中被多个活跃 Agent 同时修改的文件。
public struct FileConflictDetail: Codable, Equatable, Sendable {
    public let filePath: String
    public let fileName: String
    public let sessionIds: [String]
    public let agentLabels: [String]

    public init(
        filePath: String,
        fileName: String,
        sessionIds: [String],
        agentLabels: [String]
    ) {
        self.filePath = filePath
        self.fileName = fileName
        self.sessionIds = sessionIds
        self.agentLabels = agentLabels
    }

    private enum CodingKeys: String, CodingKey {
        case filePath, fileName, sessionIds, agentLabels
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedPath = container.tolerant(String.self, forKey: .filePath) ?? ""
        filePath = decodedPath
        let decodedName = container.tolerant(String.self, forKey: .fileName)
        if let decodedName, !decodedName.isEmpty {
            fileName = decodedName
        } else {
            fileName = decodedPath.split(separator: "/").last.map(String.init) ?? decodedPath
        }
        sessionIds = container.tolerant([String].self, forKey: .sessionIds) ?? []
        agentLabels = container.tolerant([String].self, forKey: .agentLabels) ?? []
    }
}

/// 一轮用户指令对应的确定性投影（Layer 2，无任何 LLM 参与）。
public struct TurnProjection: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let turnIndex: Int
    public let userPrompt: String
    public let startedAt: Double
    public let endedAt: Double?
    public let isRunning: Bool
    public let dominantPhase: EpisodePhase
    public let evidenceLevel: EvidenceLevel
    public let microSteps: [TurnMicroStep]
    public let episodeIds: [String]
    public let representativeEpisodeId: String
    public let actionCount: Int
    public let mutationCount: Int
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let probeCount: Int
    public let toolsUsed: [String: Int]
    public let touchedFiles: [String]
    public let inspectedFiles: [String]
    public let activeAlertCount: Int
    /// 纯确定性内容指纹（无 I/O），用于本地磁盘缓存键，避免相同内容重复调 LLM。
    public let contentHash: String
    /// 具象关键节点（v0.7）。旧版 daemon 不发该字段 → nil，UI 优雅回落。
    public let timeline: [TurnTimelineStep]?
    /// 源码级改动汇总（v0.7）。旧版 daemon 不发该字段 → nil。
    public let codeChanges: [FileChangeSummary]?
    /// 会话内置 subagent 活动（v0.7）。旧版 daemon 不发该字段 → nil。
    public let subagents: [SubagentActivity]?
    /// 当前正在执行的步骤 / 子任务开始时间（毫秒时间戳），用于实时「已耗时」跳动。
    public let currentStepStartedAt: Double?
    /// 当前正在执行的步骤 / 子任务的简短人话标签。
    public let currentStepLabel: String?
    /// v1.0：运行中 0-Token 中文进度广播。旧版 daemon 不发该字段 → nil。
    public let liveProgressNote: String?
    /// v1.0：0-Token 结构化任务清单步骤。旧版 daemon 不发该字段 → nil。
    public let planSteps: [PlanStepItem]?
    /// v1.1：结束态三秒交付质检单。旧版 daemon 不发该字段 → nil。
    public let deliveryReceipt: DeliveryReceipt?
    /// v1.1：运行期高精度护栏告警。旧版 daemon 不发该字段 → nil。
    public let activeGuardrail: GuardrailAlert?
    /// 0-Token 异常/静默停机归因。旧版 daemon 或正常完成不发该字段 → nil。
    public let stopAttribution: StopAttribution?

    private enum CodingKeys: String, CodingKey {
        case id, turnIndex, userPrompt, startedAt, endedAt, isRunning
        case dominantPhase, evidenceLevel, microSteps, episodeIds, representativeEpisodeId
        case actionCount, mutationCount, verifyPassCount, verifyFailCount, probeCount
        case toolsUsed, touchedFiles, inspectedFiles, activeAlertCount, contentHash
        case timeline, codeChanges, subagents, currentStepStartedAt, currentStepLabel
        case liveProgressNote, planSteps, deliveryReceipt, activeGuardrail, stopAttribution
    }

    public init(
        id: String,
        turnIndex: Int,
        userPrompt: String,
        startedAt: Double,
        endedAt: Double? = nil,
        isRunning: Bool,
        dominantPhase: EpisodePhase,
        evidenceLevel: EvidenceLevel,
        microSteps: [TurnMicroStep],
        episodeIds: [String],
        representativeEpisodeId: String,
        actionCount: Int,
        mutationCount: Int,
        verifyPassCount: Int,
        verifyFailCount: Int,
        probeCount: Int,
        toolsUsed: [String: Int],
        touchedFiles: [String],
        inspectedFiles: [String],
        activeAlertCount: Int,
        contentHash: String,
        timeline: [TurnTimelineStep]? = nil,
        codeChanges: [FileChangeSummary]? = nil,
        subagents: [SubagentActivity]? = nil,
        currentStepStartedAt: Double? = nil,
        currentStepLabel: String? = nil,
        liveProgressNote: String? = nil,
        planSteps: [PlanStepItem]? = nil,
        deliveryReceipt: DeliveryReceipt? = nil,
        activeGuardrail: GuardrailAlert? = nil,
        stopAttribution: StopAttribution? = nil
    ) {
        self.id = id
        self.turnIndex = turnIndex
        self.userPrompt = userPrompt
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.isRunning = isRunning
        self.dominantPhase = dominantPhase
        self.evidenceLevel = evidenceLevel
        self.microSteps = microSteps
        self.episodeIds = episodeIds
        self.representativeEpisodeId = representativeEpisodeId
        self.actionCount = actionCount
        self.mutationCount = mutationCount
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.probeCount = probeCount
        self.toolsUsed = toolsUsed
        self.touchedFiles = touchedFiles
        self.inspectedFiles = inspectedFiles
        self.activeAlertCount = activeAlertCount
        self.contentHash = contentHash
        self.timeline = timeline
        self.codeChanges = codeChanges
        self.subagents = subagents
        self.currentStepStartedAt = currentStepStartedAt
        self.currentStepLabel = currentStepLabel
        self.liveProgressNote = liveProgressNote
        self.planSteps = planSteps
        self.deliveryReceipt = deliveryReceipt
        self.activeGuardrail = activeGuardrail
        self.stopAttribution = stopAttribution
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        turnIndex = container.tolerant(Int.self, forKey: .turnIndex) ?? 0
        userPrompt = container.tolerant(String.self, forKey: .userPrompt) ?? ""
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt)
        isRunning = container.tolerant(Bool.self, forKey: .isRunning) ?? false
        dominantPhase = container.tolerant(EpisodePhase.self, forKey: .dominantPhase) ?? .exploring
        evidenceLevel = container.tolerant(EvidenceLevel.self, forKey: .evidenceLevel) ?? .staticOnly
        microSteps = container.lossyArray(TurnMicroStep.self, forKey: .microSteps)
        episodeIds = container.tolerant([String].self, forKey: .episodeIds) ?? []
        representativeEpisodeId = container.tolerant(String.self, forKey: .representativeEpisodeId) ?? ""
        actionCount = container.tolerant(Int.self, forKey: .actionCount) ?? 0
        mutationCount = container.tolerant(Int.self, forKey: .mutationCount) ?? 0
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        probeCount = container.tolerant(Int.self, forKey: .probeCount) ?? 0
        toolsUsed = container.tolerant([String: Int].self, forKey: .toolsUsed) ?? [:]
        touchedFiles = container.tolerant([String].self, forKey: .touchedFiles) ?? []
        inspectedFiles = container.tolerant([String].self, forKey: .inspectedFiles) ?? []
        activeAlertCount = container.tolerant(Int.self, forKey: .activeAlertCount) ?? 0
        contentHash = container.tolerant(String.self, forKey: .contentHash) ?? ""
        timeline = container.lossyOptionalArray(TurnTimelineStep.self, forKey: .timeline)
        codeChanges = container.lossyOptionalArray(FileChangeSummary.self, forKey: .codeChanges)
        subagents = container.lossyOptionalArray(SubagentActivity.self, forKey: .subagents)
        currentStepStartedAt = container.tolerant(Double.self, forKey: .currentStepStartedAt)
        currentStepLabel = container.tolerant(String.self, forKey: .currentStepLabel)
        liveProgressNote = container.tolerant(String.self, forKey: .liveProgressNote)
        planSteps = container.lossyOptionalArray(PlanStepItem.self, forKey: .planSteps)
        deliveryReceipt = container.tolerant(DeliveryReceipt.self, forKey: .deliveryReceipt)
        activeGuardrail = container.tolerant(GuardrailAlert.self, forKey: .activeGuardrail)
        stopAttribution = container.tolerant(StopAttribution.self, forKey: .stopAttribution)
    }

    /// 用户视角的轮次编号（从 1 开始）。
    public var displayNumber: Int { turnIndex + 1 }

    public var durationSeconds: Double? {
        guard let endedAt else { return nil }
        return max(0, (endedAt - startedAt) / 1000.0)
    }

    /// 工具轨迹单行摘要（没有叙事时的兜底文案）。
    public var toolsSummary: String {
        guard !toolsUsed.isEmpty else { return "本轮没有工具调用，仅有静默推理。" }
        let parts = toolsUsed
            .sorted { lhs, rhs in
                lhs.value == rhs.value ? lhs.key < rhs.key : lhs.value > rhs.value
            }
            .prefix(4)
            .map { "\($0.key) ×\($0.value)" }
        return "工具轨迹：" + parts.joined(separator: " · ")
    }
}

// MARK: - 干预决策建议（Steering Guidance，纯规则推导，不是 LLM 批注）

public enum SteeringDecision: String, Codable, Sendable, Equatable {
    case observe
    case intervene

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = SteeringDecision(rawValue: raw) ?? .observe
    }

    public var tintLabel: String {
        switch self {
        case .observe: return "建议先观察"
        case .intervene: return "建议插入 Steering 打断"
        }
    }

    public var isUrgent: Bool { self == .intervene }
}

public struct SteeringGuidance: Codable, Sendable, Equatable {
    public let decision: SteeringDecision
    public let headline: String
    public let detail: String
    public let recommendedAction: String
    public let steeringPrompt: String?
    public let relatedTurnId: String?
    public let relatedEpisodeId: String?
    public let alertCodes: [String]

    private enum CodingKeys: String, CodingKey {
        case decision, headline, detail, recommendedAction, steeringPrompt
        case relatedTurnId, relatedEpisodeId, alertCodes
    }

    // 宽容解码：单条建议缺字段不应该把整帧快照打挂（只是少显示一行字）。
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        decision = try container.decodeIfPresent(SteeringDecision.self, forKey: .decision) ?? .observe
        headline = try container.decodeIfPresent(String.self, forKey: .headline) ?? ""
        detail = try container.decodeIfPresent(String.self, forKey: .detail) ?? ""
        recommendedAction = try container.decodeIfPresent(String.self, forKey: .recommendedAction) ?? ""
        steeringPrompt = try container.decodeIfPresent(String.self, forKey: .steeringPrompt)
        relatedTurnId = try container.decodeIfPresent(String.self, forKey: .relatedTurnId)
        relatedEpisodeId = try container.decodeIfPresent(String.self, forKey: .relatedEpisodeId)
        alertCodes = try container.decodeIfPresent([String].self, forKey: .alertCodes) ?? []
    }
}

// MARK: - LLM 用量与缓存审计

public struct LlmUsageSummary: Codable, Sendable, Equatable {
    public let model: String
    public let remoteCalls: Int
    public let localCacheHits: Int
    public let degradedCalls: Int
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int
    public let promptCacheHitTokens: Int
    public let avgLatencyMs: Double
    public let lastCallAt: Double?
    public let ledgerPath: String?

    /// Prompt 缓存命中率（0…100 的百分比整数；没有 prompt token 时为 nil）。
    public var promptCacheHitRate: Int? {
        guard promptTokens > 0 else { return nil }
        let rate = (Double(promptCacheHitTokens) / Double(promptTokens)) * 100.0
        return min(100, max(0, Int(rate.rounded())))
    }

    /// 去掉 provider 前缀的模型短名，如 catpaw/deepseek-v4.1-flash → deepseek-v4.1-flash。
    public var shortModelName: String {
        let tail = model.split(separator: "/").last.map(String.init) ?? model
        return tail.isEmpty ? "unknown" : tail
    }

    private enum CodingKeys: String, CodingKey {
        case model, remoteCalls, localCacheHits, degradedCalls
        case promptTokens, completionTokens, totalTokens, promptCacheHitTokens
        case avgLatencyMs, lastCallAt, ledgerPath
    }

    // 宽容解码：用量条是锦上添花，缺字段就用 0 / 空，不影响主时间线渲染。
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        model = try container.decodeIfPresent(String.self, forKey: .model) ?? "unknown"
        remoteCalls = try container.decodeIfPresent(Int.self, forKey: .remoteCalls) ?? 0
        localCacheHits = try container.decodeIfPresent(Int.self, forKey: .localCacheHits) ?? 0
        degradedCalls = try container.decodeIfPresent(Int.self, forKey: .degradedCalls) ?? 0
        promptTokens = try container.decodeIfPresent(Int.self, forKey: .promptTokens) ?? 0
        completionTokens = try container.decodeIfPresent(Int.self, forKey: .completionTokens) ?? 0
        totalTokens = try container.decodeIfPresent(Int.self, forKey: .totalTokens) ?? 0
        promptCacheHitTokens = try container.decodeIfPresent(Int.self, forKey: .promptCacheHitTokens) ?? 0
        avgLatencyMs = try container.decodeIfPresent(Double.self, forKey: .avgLatencyMs) ?? 0
        lastCallAt = try container.decodeIfPresent(Double.self, forKey: .lastCallAt)
        ledgerPath = try container.decodeIfPresent(String.self, forKey: .ledgerPath)
    }
}

public struct LlmUsageCategoryBreakdown: Codable, Equatable, Sendable, Identifiable {
    public var id: String { reason }

    public let reason: String
    public let label: String
    public let triggerNote: String
    public let remoteCalls: Int
    public let localCacheHits: Int
    public let degradedCalls: Int
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int
    public let promptCacheHitTokens: Int
    public let avgLatencyMs: Int
    public let lastCallAt: Double?

    public init(
        reason: String = "other",
        label: String = "",
        triggerNote: String = "",
        remoteCalls: Int = 0,
        localCacheHits: Int = 0,
        degradedCalls: Int = 0,
        promptTokens: Int = 0,
        completionTokens: Int = 0,
        totalTokens: Int = 0,
        promptCacheHitTokens: Int = 0,
        avgLatencyMs: Int = 0,
        lastCallAt: Double? = nil
    ) {
        self.reason = reason
        self.label = label
        self.triggerNote = triggerNote
        self.remoteCalls = remoteCalls
        self.localCacheHits = localCacheHits
        self.degradedCalls = degradedCalls
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.totalTokens = totalTokens
        self.promptCacheHitTokens = promptCacheHitTokens
        self.avgLatencyMs = avgLatencyMs
        self.lastCallAt = lastCallAt
    }

    private enum CodingKeys: String, CodingKey {
        case reason, label, triggerNote
        case remoteCalls, localCacheHits, degradedCalls
        case promptTokens, completionTokens, totalTokens, promptCacheHitTokens
        case avgLatencyMs, lastCallAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        reason = container.tolerant(String.self, forKey: .reason) ?? "other"
        label = container.tolerant(String.self, forKey: .label) ?? ""
        triggerNote = container.tolerant(String.self, forKey: .triggerNote) ?? ""
        remoteCalls = container.tolerant(Int.self, forKey: .remoteCalls) ?? 0
        localCacheHits = container.tolerant(Int.self, forKey: .localCacheHits) ?? 0
        degradedCalls = container.tolerant(Int.self, forKey: .degradedCalls) ?? 0
        promptTokens = container.tolerant(Int.self, forKey: .promptTokens) ?? 0
        completionTokens = container.tolerant(Int.self, forKey: .completionTokens) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens) ?? 0
        promptCacheHitTokens = container.tolerant(Int.self, forKey: .promptCacheHitTokens) ?? 0
        avgLatencyMs = container.tolerant(Int.self, forKey: .avgLatencyMs) ?? 0
        lastCallAt = container.tolerant(Double.self, forKey: .lastCallAt)
    }
}

public struct LlmUsageWindowStats: Codable, Equatable, Sendable {
    public static let empty = LlmUsageWindowStats()

    public let remoteCalls: Int
    public let localCacheHits: Int
    public let degradedCalls: Int
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int
    public let promptCacheHitTokens: Int
    public let avgLatencyMs: Int
    public let lastCallAt: Double?
    public let byCategory: [LlmUsageCategoryBreakdown]

    /// 输入前缀缓存命中率（0…100 的百分比整数；没有输入 Token 时为 nil）。
    public var promptCacheHitRate: Int? {
        guard promptTokens > 0 else { return nil }
        let rate = (Double(promptCacheHitTokens) / Double(promptTokens)) * 100.0
        return min(100, max(0, Int(rate.rounded())))
    }

    public var totalEvents: Int {
        remoteCalls + localCacheHits + degradedCalls
    }

    public init(
        remoteCalls: Int = 0,
        localCacheHits: Int = 0,
        degradedCalls: Int = 0,
        promptTokens: Int = 0,
        completionTokens: Int = 0,
        totalTokens: Int = 0,
        promptCacheHitTokens: Int = 0,
        avgLatencyMs: Int = 0,
        lastCallAt: Double? = nil,
        byCategory: [LlmUsageCategoryBreakdown] = []
    ) {
        self.remoteCalls = remoteCalls
        self.localCacheHits = localCacheHits
        self.degradedCalls = degradedCalls
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.totalTokens = totalTokens
        self.promptCacheHitTokens = promptCacheHitTokens
        self.avgLatencyMs = avgLatencyMs
        self.lastCallAt = lastCallAt
        self.byCategory = byCategory
    }

    private enum CodingKeys: String, CodingKey {
        case remoteCalls, localCacheHits, degradedCalls
        case promptTokens, completionTokens, totalTokens, promptCacheHitTokens
        case avgLatencyMs, lastCallAt, byCategory
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        remoteCalls = container.tolerant(Int.self, forKey: .remoteCalls) ?? 0
        localCacheHits = container.tolerant(Int.self, forKey: .localCacheHits) ?? 0
        degradedCalls = container.tolerant(Int.self, forKey: .degradedCalls) ?? 0
        promptTokens = container.tolerant(Int.self, forKey: .promptTokens) ?? 0
        completionTokens = container.tolerant(Int.self, forKey: .completionTokens) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens) ?? 0
        promptCacheHitTokens = container.tolerant(Int.self, forKey: .promptCacheHitTokens) ?? 0
        avgLatencyMs = container.tolerant(Int.self, forKey: .avgLatencyMs) ?? 0
        lastCallAt = container.tolerant(Double.self, forKey: .lastCallAt)
        byCategory = container.lossyArray(LlmUsageCategoryBreakdown.self, forKey: .byCategory)
    }
}

public struct LlmUsageAuditRecord: Codable, Equatable, Sendable, Identifiable {
    public var id: String {
        "\(ts)|\(provider)|\(model)|\(reason)|\(targetId)|\(sessionId)|\(outcome)|\(totalTokens)|\(latencyMs)"
    }

    public let ts: Double
    public let provider: String
    public let model: String
    public let sessionId: String
    public let targetId: String
    public let reason: String
    public let outcome: String
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int
    public let promptCacheHitTokens: Int
    public let latencyMs: Int

    public init(
        ts: Double = 0,
        provider: String = "unknown",
        model: String = "unknown",
        sessionId: String = "",
        targetId: String = "",
        reason: String = "other",
        outcome: String = "remote_call",
        promptTokens: Int = 0,
        completionTokens: Int = 0,
        totalTokens: Int = 0,
        promptCacheHitTokens: Int = 0,
        latencyMs: Int = 0
    ) {
        self.ts = ts
        self.provider = provider
        self.model = model
        self.sessionId = sessionId
        self.targetId = targetId
        self.reason = reason
        self.outcome = outcome
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.totalTokens = totalTokens
        self.promptCacheHitTokens = promptCacheHitTokens
        self.latencyMs = latencyMs
    }

    private enum CodingKeys: String, CodingKey {
        case ts, provider, model, sessionId, targetId, reason, outcome
        case promptTokens, completionTokens, totalTokens, promptCacheHitTokens, latencyMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
        provider = container.tolerant(String.self, forKey: .provider) ?? "unknown"
        model = container.tolerant(String.self, forKey: .model) ?? "unknown"
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        targetId = container.tolerant(String.self, forKey: .targetId) ?? ""
        reason = container.tolerant(String.self, forKey: .reason) ?? "other"
        outcome = container.tolerant(String.self, forKey: .outcome) ?? "remote_call"
        promptTokens = container.tolerant(Int.self, forKey: .promptTokens) ?? 0
        completionTokens = container.tolerant(Int.self, forKey: .completionTokens) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens) ?? 0
        promptCacheHitTokens = container.tolerant(Int.self, forKey: .promptCacheHitTokens) ?? 0
        latencyMs = container.tolerant(Int.self, forKey: .latencyMs) ?? 0
    }
}

public struct LlmUsageAuditSnapshot: Codable, Equatable, Sendable {
    public static let empty = LlmUsageAuditSnapshot()

    public let generatedAt: Double
    public let ledgerPath: String?
    public let today: LlmUsageWindowStats
    public let last7Days: LlmUsageWindowStats
    public let allTime: LlmUsageWindowStats
    public let recentRecords: [LlmUsageAuditRecord]

    public init(
        generatedAt: Double = 0,
        ledgerPath: String? = nil,
        today: LlmUsageWindowStats = .empty,
        last7Days: LlmUsageWindowStats = .empty,
        allTime: LlmUsageWindowStats = .empty,
        recentRecords: [LlmUsageAuditRecord] = []
    ) {
        self.generatedAt = generatedAt
        self.ledgerPath = ledgerPath
        self.today = today
        self.last7Days = last7Days
        self.allTime = allTime
        self.recentRecords = recentRecords
    }

    private enum CodingKeys: String, CodingKey {
        case generatedAt, ledgerPath, today, last7Days, allTime, recentRecords
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        ledgerPath = container.tolerant(String.self, forKey: .ledgerPath)
        today = container.tolerant(LlmUsageWindowStats.self, forKey: .today) ?? .empty
        last7Days = container.tolerant(LlmUsageWindowStats.self, forKey: .last7Days) ?? .empty
        allTime = container.tolerant(LlmUsageWindowStats.self, forKey: .allTime) ?? .empty
        recentRecords = container.lossyArray(LlmUsageAuditRecord.self, forKey: .recentRecords)
    }
}

public struct SemanticAnnotation: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let targetEpisodeId: String
    /// 批注挂在轮次上时的目标轮次 id（旧版 daemon 不发送该字段）。
    public let targetTurnId: String?
    /// 生成批注时的内容指纹，用于本地磁盘缓存校验。
    public let contentHash: String?
    /// 该批注是否直接命中本地缓存（避免重复调 LLM）。
    public let cacheHit: Bool?
    public let verdict: String
    public let confidence: String
    public let citedFactIds: [String]
    public let verificationStatus: String
    public let rejectionReason: String?
    public let stageTitle: String?
    public let whatChanged: String?
    public let decisionNote: String?
    public let oneLineSummary: String
    public let steeringPrompt: String?
    public let createdAt: Double

    private enum CodingKeys: String, CodingKey {
        case id, targetEpisodeId, targetTurnId, contentHash, cacheHit
        case verdict, confidence, citedFactIds, verificationStatus, rejectionReason
        case stageTitle, whatChanged, decisionNote, oneLineSummary, steeringPrompt, createdAt
    }

    public init(
        id: String,
        targetEpisodeId: String,
        targetTurnId: String? = nil,
        contentHash: String? = nil,
        cacheHit: Bool? = nil,
        verdict: String,
        confidence: String,
        citedFactIds: [String],
        verificationStatus: String,
        rejectionReason: String? = nil,
        stageTitle: String? = nil,
        whatChanged: String? = nil,
        decisionNote: String? = nil,
        oneLineSummary: String,
        steeringPrompt: String? = nil,
        createdAt: Double
    ) {
        self.id = id
        self.targetEpisodeId = targetEpisodeId
        self.targetTurnId = targetTurnId
        self.contentHash = contentHash
        self.cacheHit = cacheHit
        self.verdict = verdict
        self.confidence = confidence
        self.citedFactIds = citedFactIds
        self.verificationStatus = verificationStatus
        self.rejectionReason = rejectionReason
        self.stageTitle = stageTitle
        self.whatChanged = whatChanged
        self.decisionNote = decisionNote
        self.oneLineSummary = oneLineSummary
        self.steeringPrompt = steeringPrompt
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        targetEpisodeId = container.tolerant(String.self, forKey: .targetEpisodeId) ?? ""
        targetTurnId = container.tolerant(String.self, forKey: .targetTurnId)
        contentHash = container.tolerant(String.self, forKey: .contentHash)
        cacheHit = container.tolerant(Bool.self, forKey: .cacheHit)
        verdict = container.tolerant(String.self, forKey: .verdict) ?? ""
        confidence = container.tolerant(String.self, forKey: .confidence) ?? ""
        citedFactIds = container.tolerant([String].self, forKey: .citedFactIds) ?? []
        verificationStatus = container.tolerant(String.self, forKey: .verificationStatus) ?? ""
        rejectionReason = container.tolerant(String.self, forKey: .rejectionReason)
        stageTitle = container.tolerant(String.self, forKey: .stageTitle)
        whatChanged = container.tolerant(String.self, forKey: .whatChanged)
        decisionNote = container.tolerant(String.self, forKey: .decisionNote)
        oneLineSummary = container.tolerant(String.self, forKey: .oneLineSummary) ?? ""
        steeringPrompt = container.tolerant(String.self, forKey: .steeringPrompt)
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
    }

    public var isAcceptedOrOffline: Bool {
        verificationStatus != "rejected_hallucination"
    }
}

public struct SessionSummary: Codable, Sendable, Equatable {
    public let totalTurns: Int
    public let totalFacts: Int
    public let totalActions: Int
    public let totalMutations: Int
    public let totalVerifies: Int
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let probeCount: Int
    public let errorCount: Int
    public let compactionCount: Int
    public let uniqueTouchedFiles: [String]
    public let durationMs: Double
    public let unverifiedMutationsRemaining: Int

    public static let empty = SessionSummary()

    private enum CodingKeys: String, CodingKey {
        case totalTurns, totalFacts, totalActions, totalMutations, totalVerifies
        case verifyPassCount, verifyFailCount, probeCount, errorCount, compactionCount
        case uniqueTouchedFiles, durationMs, unverifiedMutationsRemaining
    }

    public init(
        totalTurns: Int = 0,
        totalFacts: Int = 0,
        totalActions: Int = 0,
        totalMutations: Int = 0,
        totalVerifies: Int = 0,
        verifyPassCount: Int = 0,
        verifyFailCount: Int = 0,
        probeCount: Int = 0,
        errorCount: Int = 0,
        compactionCount: Int = 0,
        uniqueTouchedFiles: [String] = [],
        durationMs: Double = 0,
        unverifiedMutationsRemaining: Int = 0
    ) {
        self.totalTurns = totalTurns
        self.totalFacts = totalFacts
        self.totalActions = totalActions
        self.totalMutations = totalMutations
        self.totalVerifies = totalVerifies
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.probeCount = probeCount
        self.errorCount = errorCount
        self.compactionCount = compactionCount
        self.uniqueTouchedFiles = uniqueTouchedFiles
        self.durationMs = durationMs
        self.unverifiedMutationsRemaining = unverifiedMutationsRemaining
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalTurns = container.tolerant(Int.self, forKey: .totalTurns) ?? 0
        totalFacts = container.tolerant(Int.self, forKey: .totalFacts) ?? 0
        totalActions = container.tolerant(Int.self, forKey: .totalActions) ?? 0
        totalMutations = container.tolerant(Int.self, forKey: .totalMutations) ?? 0
        totalVerifies = container.tolerant(Int.self, forKey: .totalVerifies) ?? 0
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        probeCount = container.tolerant(Int.self, forKey: .probeCount) ?? 0
        errorCount = container.tolerant(Int.self, forKey: .errorCount) ?? 0
        compactionCount = container.tolerant(Int.self, forKey: .compactionCount) ?? 0
        uniqueTouchedFiles = container.tolerant([String].self, forKey: .uniqueTouchedFiles) ?? []
        durationMs = container.tolerant(Double.self, forKey: .durationMs) ?? 0
        unverifiedMutationsRemaining = container.tolerant(Int.self, forKey: .unverifiedMutationsRemaining) ?? 0
    }
}

public struct SessionProjection: Codable, Sendable, Equatable {
    public let sessionId: String
    public let agentType: String
    public let cwd: String
    public let lifecycleState: LifecycleState
    public let health: HealthLevel
    public let currentTurnPrompt: String
    public let episodes: [Episode]
    /// 轮次级投影（最新轮次在最后）。旧版 daemon 不发送该字段，解码时回落为 []。
    public let turns: [TurnProjection]
    public let alerts: [RuleAlert]
    public let steeringGuidance: SteeringGuidance?
    public let annotations: [SemanticAnnotation]
    public let summary: SessionSummary

    private enum CodingKeys: String, CodingKey {
        case sessionId, agentType, cwd, lifecycleState, health, currentTurnPrompt
        case episodes, turns, alerts, steeringGuidance, annotations, summary
    }

    public static func empty(
        sessionId: String = "",
        agentType: String = "unknown",
        cwd: String = "",
        lifecycleState: LifecycleState = .idle
    ) -> SessionProjection {
        SessionProjection(
            sessionId: sessionId,
            agentType: agentType,
            cwd: cwd,
            lifecycleState: lifecycleState,
            health: .healthy,
            currentTurnPrompt: "",
            episodes: [],
            turns: [],
            alerts: [],
            steeringGuidance: nil,
            annotations: [],
            summary: .empty
        )
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "unknown"
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        lifecycleState = container.tolerant(LifecycleState.self, forKey: .lifecycleState) ?? .idle
        health = container.tolerant(HealthLevel.self, forKey: .health) ?? .healthy
        currentTurnPrompt = container.tolerant(String.self, forKey: .currentTurnPrompt) ?? ""
        episodes = container.lossyArray(Episode.self, forKey: .episodes)
        // 向后兼容：老版本 daemon 的快照里没有 turns / steeringGuidance。
        turns = container.lossyArray(TurnProjection.self, forKey: .turns)
        alerts = container.lossyArray(RuleAlert.self, forKey: .alerts)
        steeringGuidance = container.tolerant(SteeringGuidance.self, forKey: .steeringGuidance)
        annotations = container.lossyArray(SemanticAnnotation.self, forKey: .annotations)
        summary = container.tolerant(SessionSummary.self, forKey: .summary) ?? .empty
    }

    func with(lifecycleState: LifecycleState) -> SessionProjection {
        SessionProjection(
            sessionId: sessionId,
            agentType: agentType,
            cwd: cwd,
            lifecycleState: lifecycleState,
            health: health,
            currentTurnPrompt: currentTurnPrompt,
            episodes: episodes,
            turns: turns,
            alerts: alerts,
            steeringGuidance: steeringGuidance,
            annotations: annotations,
            summary: summary
        )
    }

    init(
        sessionId: String,
        agentType: String,
        cwd: String,
        lifecycleState: LifecycleState,
        health: HealthLevel,
        currentTurnPrompt: String,
        episodes: [Episode],
        turns: [TurnProjection],
        alerts: [RuleAlert],
        steeringGuidance: SteeringGuidance?,
        annotations: [SemanticAnnotation],
        summary: SessionSummary
    ) {
        self.sessionId = sessionId
        self.agentType = agentType
        self.cwd = cwd
        self.lifecycleState = lifecycleState
        self.health = health
        self.currentTurnPrompt = currentTurnPrompt
        self.episodes = episodes
        self.turns = turns
        self.alerts = alerts
        self.steeringGuidance = steeringGuidance
        self.annotations = annotations
        self.summary = summary
    }

    public var activeAlerts: [RuleAlert] {
        alerts.filter { !$0.isResolved }
    }

    public var resolvedAlerts: [RuleAlert] {
        alerts.filter { $0.isResolved }
    }

    public func annotation(for episodeId: String) -> SemanticAnnotation? {
        annotations.last(where: { $0.targetEpisodeId == episodeId && $0.isAcceptedOrOffline })
    }

    /// 轮次级批注查找：优先精确命中 targetTurnId，其次回落到该轮任何代表阶段的
    /// 最新有效批注（兼容只按阶段写入的历史批注）。
    public func annotation(forTurn turn: TurnProjection) -> SemanticAnnotation? {
        if let direct = annotations.last(where: { $0.targetTurnId == turn.id && $0.isAcceptedOrOffline }) {
            return direct
        }
        var episodeIds = Set(turn.episodeIds)
        episodeIds.insert(turn.representativeEpisodeId)
        return annotations
            .filter { episodeIds.contains($0.targetEpisodeId) && $0.isAcceptedOrOffline }
            .max(by: { $0.createdAt < $1.createdAt })
    }

    public var latestSteeringPrompt: String? {
        for alert in activeAlerts.reversed() {
            if let prompt = annotation(for: alert.episodeId)?.steeringPrompt, !prompt.isEmpty {
                return prompt
            }
        }
        for ann in annotations.reversed() where ann.isAcceptedOrOffline {
            if let prompt = ann.steeringPrompt, !prompt.isEmpty {
                return prompt
            }
        }
        return nil
    }
}

public struct ActiveToolStatus: Codable, Sendable, Equatable {
    public let callId: String?
    public let toolName: String
    public let startedAt: Double
    public let detail: String?
    public let requiresApprovalHint: Bool?
    public let toolSummary: String?

    public init(
        callId: String? = nil,
        toolName: String,
        startedAt: Double,
        detail: String? = nil,
        requiresApprovalHint: Bool? = nil,
        toolSummary: String? = nil
    ) {
        self.callId = callId
        self.toolName = toolName
        self.startedAt = startedAt
        self.detail = detail
        self.requiresApprovalHint = requiresApprovalHint
        self.toolSummary = toolSummary
    }

    private enum CodingKeys: String, CodingKey {
        case callId, toolName, startedAt, detail, requiresApprovalHint, toolSummary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        callId = container.tolerant(String.self, forKey: .callId)
        toolName = container.tolerant(String.self, forKey: .toolName) ?? ""
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        detail = container.tolerant(String.self, forKey: .detail)
        requiresApprovalHint = container.tolerant(Bool.self, forKey: .requiresApprovalHint)
        toolSummary = container.tolerant(String.self, forKey: .toolSummary)
    }
}

// ============================================================================
// 外部无头任务上下文模型（通用一等公民，支持 Multica / Linear / GitHub / Cron 等）
// ============================================================================

public struct ExternalTaskNode: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let identifier: String
    public let title: String
    public let status: String?
    public let statusCategory: String?
    public let parentIssueId: String?
    public let assignee: String?
    public let depth: Int
    public let ownership: ExternalTaskOwnership?
    public let ownerUserId: String?
    public let ownerName: String?

    public init(
        id: String,
        identifier: String,
        title: String,
        status: String? = nil,
        statusCategory: String? = nil,
        parentIssueId: String? = nil,
        assignee: String? = nil,
        depth: Int = 0,
        ownership: ExternalTaskOwnership? = nil,
        ownerUserId: String? = nil,
        ownerName: String? = nil
    ) {
        self.id = id
        self.identifier = identifier
        self.title = title
        self.status = status
        self.statusCategory = statusCategory
        self.parentIssueId = parentIssueId
        self.assignee = assignee
        self.depth = depth
        self.ownership = ownership
        self.ownerUserId = ownerUserId
        self.ownerName = ownerName
    }

    private enum CodingKeys: String, CodingKey {
        case id, identifier, title, status, statusCategory, parentIssueId, assignee, depth
        case ownership, ownerUserId, ownerName
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        identifier = container.tolerant(String.self, forKey: .identifier) ?? ""
        title = container.tolerant(String.self, forKey: .title) ?? ""
        status = container.tolerant(String.self, forKey: .status)
        statusCategory = container.tolerant(String.self, forKey: .statusCategory)
        parentIssueId = container.tolerant(String.self, forKey: .parentIssueId)
        assignee = container.tolerant(String.self, forKey: .assignee)
        depth = container.tolerant(Int.self, forKey: .depth) ?? 0
        ownership = container.tolerant(ExternalTaskOwnership.self, forKey: .ownership)
        ownerUserId = container.tolerant(String.self, forKey: .ownerUserId)
        ownerName = container.tolerant(String.self, forKey: .ownerName)
    }

    public var isCompleted: Bool {
        let cat = statusCategory?.lowercased() ?? ""
        let st = status?.lowercased() ?? ""
        return cat == "completed" || st == "done" || st == "completed" || st == "closed"
    }

    public var isCancelled: Bool {
        let cat = statusCategory?.lowercased() ?? ""
        let st = status?.lowercased() ?? ""
        return cat == "cancelled" || cat == "canceled" || st == "cancelled" || st == "canceled"
    }

    public var isInProgress: Bool {
        let cat = statusCategory?.lowercased() ?? ""
        let st = status?.lowercased() ?? ""
        return cat == "started" || st == "in_progress" || st == "running" || st == "in_review"
    }
}

public enum ExternalTaskOwnership: String, Codable, Hashable, Sendable {
    case mine
    case others
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ExternalTaskOwnership(rawValue: raw) ?? .unknown
    }
}

public struct ExternalTaskContext: Codable, Hashable, Sendable {
    public let provider: String?
    public let providerLabel: String?
    public let workspaceId: String?
    public let workspaceSlug: String?
    public let taskShortId: String?
    public let issueId: String
    public let identifier: String?
    public let title: String?
    public let status: String?
    public let statusCategory: String?
    public let assignee: String?
    public let triggerKind: String?
    public let triggerSummary: String?
    public let targetRepo: String?
    public let issueUrl: String?
    public let rootIssueId: String?
    public let rootIdentifier: String?
    public let rootTitle: String?
    public let rootIssueUrl: String?
    public let issueTree: [ExternalTaskNode]?
    public let ownership: ExternalTaskOwnership?
    public let ownerUserId: String?
    public let ownerName: String?

    public init(
        workspaceId: String? = nil,
        workspaceSlug: String? = nil,
        taskShortId: String? = nil,
        issueId: String,
        identifier: String? = nil,
        title: String? = nil,
        status: String? = nil,
        statusCategory: String? = nil,
        assignee: String? = nil,
        triggerKind: String? = nil,
        triggerSummary: String? = nil,
        targetRepo: String? = nil,
        issueUrl: String? = nil,
        rootIssueId: String? = nil,
        rootIdentifier: String? = nil,
        rootTitle: String? = nil,
        rootIssueUrl: String? = nil,
        issueTree: [ExternalTaskNode]? = nil,
        ownership: ExternalTaskOwnership? = nil,
        ownerUserId: String? = nil,
        ownerName: String? = nil,
        provider: String? = nil,
        providerLabel: String? = nil
    ) {
        self.provider = provider
        self.providerLabel = providerLabel
        self.workspaceId = workspaceId
        self.workspaceSlug = workspaceSlug
        self.taskShortId = taskShortId
        self.issueId = issueId
        self.identifier = identifier
        self.title = title
        self.status = status
        self.statusCategory = statusCategory
        self.assignee = assignee
        self.triggerKind = triggerKind
        self.triggerSummary = triggerSummary
        self.targetRepo = targetRepo
        self.issueUrl = issueUrl
        self.rootIssueId = rootIssueId
        self.rootIdentifier = rootIdentifier
        self.rootTitle = rootTitle
        self.rootIssueUrl = rootIssueUrl
        self.issueTree = issueTree
        self.ownership = ownership
        self.ownerUserId = ownerUserId
        self.ownerName = ownerName
    }

    private enum CodingKeys: String, CodingKey {
        case provider, providerLabel
        case workspaceId, workspaceSlug, taskShortId, issueId, identifier, title
        case status, statusCategory, assignee, triggerKind, triggerSummary, targetRepo
        case issueUrl, rootIssueId, rootIdentifier, rootTitle, rootIssueUrl, issueTree
        case ownership, ownerUserId, ownerName
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        provider = container.tolerant(String.self, forKey: .provider)
        providerLabel = container.tolerant(String.self, forKey: .providerLabel)
        workspaceId = container.tolerant(String.self, forKey: .workspaceId)
        workspaceSlug = container.tolerant(String.self, forKey: .workspaceSlug)
        taskShortId = container.tolerant(String.self, forKey: .taskShortId)
        issueId = container.tolerant(String.self, forKey: .issueId) ?? ""
        identifier = container.tolerant(String.self, forKey: .identifier)
        title = container.tolerant(String.self, forKey: .title)
        status = container.tolerant(String.self, forKey: .status)
        statusCategory = container.tolerant(String.self, forKey: .statusCategory)
        assignee = container.tolerant(String.self, forKey: .assignee)
        triggerKind = container.tolerant(String.self, forKey: .triggerKind)
        triggerSummary = container.tolerant(String.self, forKey: .triggerSummary)
        targetRepo = container.tolerant(String.self, forKey: .targetRepo)
        issueUrl = container.tolerant(String.self, forKey: .issueUrl)
        rootIssueId = container.tolerant(String.self, forKey: .rootIssueId)
        rootIdentifier = container.tolerant(String.self, forKey: .rootIdentifier)
        rootTitle = container.tolerant(String.self, forKey: .rootTitle)
        rootIssueUrl = container.tolerant(String.self, forKey: .rootIssueUrl)
        issueTree = container.tolerant([ExternalTaskNode].self, forKey: .issueTree)
        ownership = container.tolerant(ExternalTaskOwnership.self, forKey: .ownership)
        ownerUserId = container.tolerant(String.self, forKey: .ownerUserId)
        ownerName = container.tolerant(String.self, forKey: .ownerName)
    }

    public var resolvedProvider: String? {
        if let raw = provider?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            return raw
        }
        let urls = [issueUrl, rootIssueUrl]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        for rawUrl in urls {
            if let host = URL(string: rawUrl)?.host?.lowercased() {
                if host == "linear.app" || host.hasSuffix(".linear.app") {
                    return "linear"
                }
                if host == "github.com" || host.hasSuffix(".github.com") {
                    return "github"
                }
                if host.contains("multica") {
                    return "multica"
                }
            }
        }
        return nil
    }

    public var displayProviderName: String {
        if let label = providerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return label
        }
        if let rawProvider = resolvedProvider?.trimmingCharacters(in: .whitespacesAndNewlines), !rawProvider.isEmpty {
            switch rawProvider.lowercased() {
            case "multica": return "Multica"
            case "linear": return "Linear"
            case "github": return "GitHub"
            case "jira": return "Jira"
            case "cron": return "定时任务"
            default:
                return rawProvider.prefix(1).uppercased() + rawProvider.dropFirst()
            }
        }
        return "外部任务"
    }

    public var triggerLabel: String? {
        switch triggerKind?.lowercased() {
        case "wakeup": return "定时唤醒"
        case "comment": return "由新评论触发"
        case "ownership": return "新指派任务"
        case "run": return "自动执行"
        default: return nil
        }
    }
}

public struct TerminalRoutingHint: Codable, Equatable, Sendable {
    public let termProgram: String?
    public let termBundleId: String?
    public let tty: String?
    public let tmuxPane: String?
    public let tmuxClientTty: String?
    public let itermSessionId: String?
    public let weztermPane: String?
    public let kittyWindowId: String?
    public let zellijPaneId: String?
    public let cmuxSurfaceId: String?
    public let hostPid: Int?

    public init(
        termProgram: String? = nil,
        termBundleId: String? = nil,
        tty: String? = nil,
        tmuxPane: String? = nil,
        tmuxClientTty: String? = nil,
        itermSessionId: String? = nil,
        weztermPane: String? = nil,
        kittyWindowId: String? = nil,
        zellijPaneId: String? = nil,
        cmuxSurfaceId: String? = nil,
        hostPid: Int? = nil
    ) {
        self.termProgram = termProgram
        self.termBundleId = termBundleId
        self.tty = tty
        self.tmuxPane = tmuxPane
        self.tmuxClientTty = tmuxClientTty
        self.itermSessionId = itermSessionId
        self.weztermPane = weztermPane
        self.kittyWindowId = kittyWindowId
        self.zellijPaneId = zellijPaneId
        self.cmuxSurfaceId = cmuxSurfaceId
        self.hostPid = hostPid
    }

    private enum CodingKeys: String, CodingKey {
        case termProgram, termBundleId, tty, tmuxPane, tmuxClientTty
        case itermSessionId, weztermPane, kittyWindowId, zellijPaneId, cmuxSurfaceId, hostPid
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        termProgram = container.tolerant(String.self, forKey: .termProgram)
        termBundleId = container.tolerant(String.self, forKey: .termBundleId)
        tty = container.tolerant(String.self, forKey: .tty)
        tmuxPane = container.tolerant(String.self, forKey: .tmuxPane)
        tmuxClientTty = container.tolerant(String.self, forKey: .tmuxClientTty)
        itermSessionId = container.tolerant(String.self, forKey: .itermSessionId)
        weztermPane = container.tolerant(String.self, forKey: .weztermPane)
        kittyWindowId = container.tolerant(String.self, forKey: .kittyWindowId)
        zellijPaneId = container.tolerant(String.self, forKey: .zellijPaneId)
        cmuxSurfaceId = container.tolerant(String.self, forKey: .cmuxSurfaceId)
        hostPid = container.tolerant(Int.self, forKey: .hostPid)
    }
}

public enum CommandBudgetTier: String, Codable, Sendable, Equatable {
    case t0Instant = "T0_instant"
    case t1Search = "T1_search"
    case t2ScriptNet = "T2_script_net"
    case t3BuildTest = "T3_build_test"
    case t4DaemonWait = "T4_daemon_wait"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CommandBudgetTier(rawValue: raw) ?? .unknown
    }
}

public enum CommandAntiPatternCode: String, Codable, Sendable, Equatable {
    case broadDirUnexcludedScan = "broad_dir_unexcluded_scan"
    case unexcludedRecursiveGrep = "unexcluded_recursive_grep"
    case pipeHeadFullScan = "pipe_head_full_scan"
    case curlWithoutTimeout = "curl_without_timeout"
    case missingInputStdinWait = "missing_input_stdin_wait"
    case interactiveRemoteCmd = "interactive_remote_cmd"
}

public enum ProcessProbeVerdict: String, Codable, Sendable, Equatable {
    case waitingIoOrInput = "waiting_io_or_input"
    case cpuSpinRunaway = "cpu_spin_runaway"
    case multiCoreActive = "multi_core_active"
    case singleCoreHighCpu = "single_core_high_cpu"
    case activeBuildTree = "active_build_tree"
    case running
    case notFound = "not_found"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ProcessProbeVerdict(rawValue: raw) ?? .unknown
    }
}

public enum CommandLivenessSeverity: String, Codable, Sendable, Equatable {
    case healthy
    case baselineSlowInfo = "baseline_slow_info"
    case suspectAmber = "suspect_amber"
    case hardStuckRed = "hard_stuck_red"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CommandLivenessSeverity(rawValue: raw) ?? .unknown
    }
}

public enum CommandStallSensitivity: String, Codable, Sendable, Equatable, CaseIterable {
    case strictDeadlockOnly = "strict_deadlock_only"
    case balanced = "balanced"
    case off = "off"

    public var title: String {
        switch self {
        case .strictDeadlockOnly: return "仅确定性卡死"
        case .balanced: return "标准"
        case .off: return "关闭"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CommandStallSensitivity(rawValue: raw) ?? .strictDeadlockOnly
    }
}

public enum CommandSloSuppressMode: String, Codable, Sendable, Equatable {
    case once
    case snooze24h = "snooze_24h"
    case whitelistProject = "whitelist_project"
    case clear

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CommandSloSuppressMode(rawValue: raw) ?? .once
    }
}

public struct CommandSloOverrideEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public let key: String
    public let projectKey: String
    public let commandKey: String
    public let mode: String
    public let createdAt: Double
    public let untilTs: Double?

    public init(
        key: String = "",
        projectKey: String = "",
        commandKey: String = "",
        mode: String = "snooze_24h",
        createdAt: Double = 0,
        untilTs: Double? = nil
    ) {
        self.key = key
        self.projectKey = projectKey
        self.commandKey = commandKey
        self.mode = mode
        self.createdAt = createdAt
        self.untilTs = untilTs
    }

    private enum CodingKeys: String, CodingKey {
        case key, projectKey, commandKey, mode, createdAt, untilTs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        key = container.tolerant(String.self, forKey: .key) ?? ""
        projectKey = container.tolerant(String.self, forKey: .projectKey) ?? ""
        commandKey = container.tolerant(String.self, forKey: .commandKey) ?? ""
        mode = container.tolerant(String.self, forKey: .mode) ?? "snooze_24h"
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
        untilTs = container.tolerant(Double.self, forKey: .untilTs)
    }
}

public struct CommandSloConfigSnapshot: Codable, Sendable, Equatable {
    public let sensitivity: CommandStallSensitivity
    public let overrides: [CommandSloOverrideEntry]

    public init(
        sensitivity: CommandStallSensitivity = .strictDeadlockOnly,
        overrides: [CommandSloOverrideEntry] = []
    ) {
        self.sensitivity = sensitivity
        self.overrides = overrides
    }

    private enum CodingKeys: String, CodingKey {
        case sensitivity, overrides
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sensitivity = container.tolerant(CommandStallSensitivity.self, forKey: .sensitivity) ?? .strictDeadlockOnly
        overrides = container.lossyArray(CommandSloOverrideEntry.self, forKey: .overrides)
    }
}

public struct StalledCommandDiagnosis: Codable, Sendable, Equatable {
    public let commandKey: String
    public let tier: CommandBudgetTier
    public let elapsedMs: Double
    public let expectedP95Ms: Double?
    public let effectiveTimeoutMs: Double
    public let antiPatterns: [CommandAntiPatternCode]
    public let probeVerdict: ProcessProbeVerdict?
    public let probeDetail: String?
    public let diagnosisHeadline: String
    public let steeringPrompt: String
    public let actionability: String?
    public let actionHint: String?
    public let severity: CommandLivenessSeverity?
    public let pid: Int?
    public let projectScopedBaseline: Bool?

    public init(
        commandKey: String = "",
        tier: CommandBudgetTier = .t2ScriptNet,
        elapsedMs: Double = 0,
        expectedP95Ms: Double? = nil,
        effectiveTimeoutMs: Double = 0,
        antiPatterns: [CommandAntiPatternCode] = [],
        probeVerdict: ProcessProbeVerdict? = nil,
        probeDetail: String? = nil,
        diagnosisHeadline: String = "",
        steeringPrompt: String = "",
        actionability: String? = nil,
        actionHint: String? = nil,
        severity: CommandLivenessSeverity? = nil,
        pid: Int? = nil,
        projectScopedBaseline: Bool? = nil
    ) {
        self.commandKey = commandKey
        self.tier = tier
        self.elapsedMs = elapsedMs
        self.expectedP95Ms = expectedP95Ms
        self.effectiveTimeoutMs = effectiveTimeoutMs
        self.antiPatterns = antiPatterns
        self.probeVerdict = probeVerdict
        self.probeDetail = probeDetail
        self.diagnosisHeadline = diagnosisHeadline
        self.steeringPrompt = steeringPrompt
        self.actionability = actionability
        self.actionHint = actionHint
        self.severity = severity
        self.pid = pid
        self.projectScopedBaseline = projectScopedBaseline
    }

    private enum CodingKeys: String, CodingKey {
        case commandKey, tier, elapsedMs, expectedP95Ms, effectiveTimeoutMs
        case antiPatterns, probeVerdict, probeDetail, diagnosisHeadline, steeringPrompt
        case actionability, actionHint, severity, pid, projectScopedBaseline
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        commandKey = container.tolerant(String.self, forKey: .commandKey) ?? ""
        tier = container.tolerant(CommandBudgetTier.self, forKey: .tier) ?? .unknown
        elapsedMs = container.tolerant(Double.self, forKey: .elapsedMs) ?? 0
        expectedP95Ms = container.tolerant(Double.self, forKey: .expectedP95Ms)
        effectiveTimeoutMs = container.tolerant(Double.self, forKey: .effectiveTimeoutMs) ?? 0
        antiPatterns = container.lossyArray(CommandAntiPatternCode.self, forKey: .antiPatterns)
        probeVerdict = container.tolerant(ProcessProbeVerdict.self, forKey: .probeVerdict)
        probeDetail = container.tolerant(String.self, forKey: .probeDetail)
        diagnosisHeadline = container.tolerant(String.self, forKey: .diagnosisHeadline) ?? ""
        steeringPrompt = container.tolerant(String.self, forKey: .steeringPrompt) ?? ""
        actionability = container.tolerant(String.self, forKey: .actionability)
        actionHint = container.tolerant(String.self, forKey: .actionHint)
        severity = container.tolerant(CommandLivenessSeverity.self, forKey: .severity)
        pid = container.tolerant(Int.self, forKey: .pid)
        projectScopedBaseline = container.tolerant(Bool.self, forKey: .projectScopedBaseline)
    }
}

public typealias StalledDiagnosis = StalledCommandDiagnosis

public struct LiveSessionSnapshot: Codable, Sendable, Identifiable, Equatable {
    public var id: String { sessionId }

    public let sessionId: String
    public let agentType: String
    public let cwd: String
    public let projectName: String
    public let sourcePath: String?
    public let parentSessionId: String?
    public let subagentType: String?
    public let isActive: Bool
    public let lastActivityAt: Double
    public let liveState: LifecycleState
    public let headline: String
    public let activeTool: ActiveToolStatus?
    public let waitingPrompt: String?
    public let stalledDiagnosis: StalledCommandDiagnosis?
    public let externalTask: ExternalTaskContext?
    public let terminal: TerminalRoutingHint?
    public let projection: SessionProjection

    public init(
        sessionId: String,
        agentType: String,
        cwd: String,
        projectName: String,
        sourcePath: String? = nil,
        parentSessionId: String? = nil,
        subagentType: String? = nil,
        isActive: Bool,
        lastActivityAt: Double,
        liveState: LifecycleState,
        headline: String,
        activeTool: ActiveToolStatus? = nil,
        waitingPrompt: String? = nil,
        stalledDiagnosis: StalledCommandDiagnosis? = nil,
        externalTask: ExternalTaskContext? = nil,
        terminal: TerminalRoutingHint? = nil,
        projection: SessionProjection
    ) {
        self.sessionId = sessionId
        self.agentType = agentType
        self.cwd = cwd
        self.projectName = projectName
        self.sourcePath = sourcePath
        self.parentSessionId = parentSessionId
        self.subagentType = subagentType
        self.isActive = isActive
        self.lastActivityAt = lastActivityAt
        self.liveState = liveState
        self.headline = headline
        self.activeTool = activeTool
        self.waitingPrompt = waitingPrompt
        self.stalledDiagnosis = stalledDiagnosis
        self.externalTask = externalTask
        self.terminal = terminal
        self.projection = projection
    }

    private enum CodingKeys: String, CodingKey {
        case sessionId, agentType, cwd, projectName, sourcePath, parentSessionId, subagentType
        case isActive, lastActivityAt, liveState, headline, activeTool, waitingPrompt, stalledDiagnosis
        case externalTask, terminal, projection
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case multicaIssue
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let legacyContainer = try? decoder.container(keyedBy: LegacyCodingKeys.self)
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "unknown"
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        sourcePath = container.tolerant(String.self, forKey: .sourcePath)
        parentSessionId = container.tolerant(String.self, forKey: .parentSessionId)
        subagentType = container.tolerant(String.self, forKey: .subagentType)
        isActive = container.tolerant(Bool.self, forKey: .isActive) ?? false
        lastActivityAt = container.tolerant(Double.self, forKey: .lastActivityAt) ?? 0
        liveState = container.tolerant(LifecycleState.self, forKey: .liveState) ?? .idle
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        activeTool = container.tolerant(ActiveToolStatus.self, forKey: .activeTool)
        waitingPrompt = container.tolerant(String.self, forKey: .waitingPrompt)
        stalledDiagnosis = container.tolerant(StalledCommandDiagnosis.self, forKey: .stalledDiagnosis)
        externalTask = container.tolerant(ExternalTaskContext.self, forKey: .externalTask)
            ?? legacyContainer?.tolerant(ExternalTaskContext.self, forKey: .multicaIssue)
        terminal = container.tolerant(TerminalRoutingHint.self, forKey: .terminal)
        projection = container.tolerant(SessionProjection.self, forKey: .projection)
            ?? SessionProjection.empty(
                sessionId: sessionId,
                agentType: agentType,
                cwd: cwd,
                lifecycleState: liveState
            )
    }

    func with(liveState: LifecycleState, waitingPrompt: String? = nil) -> LiveSessionSnapshot {
        LiveSessionSnapshot(
            sessionId: sessionId,
            agentType: agentType,
            cwd: cwd,
            projectName: projectName,
            sourcePath: sourcePath,
            parentSessionId: parentSessionId,
            subagentType: subagentType,
            isActive: isActive,
            lastActivityAt: lastActivityAt,
            liveState: liveState,
            headline: headline,
            activeTool: activeTool,
            waitingPrompt: waitingPrompt,
            stalledDiagnosis: stalledDiagnosis,
            externalTask: externalTask,
            terminal: terminal,
            projection: projection.with(lifecycleState: liveState)
        )
    }
}

// ============================================================================
// 项目级工作区 & 任务波次（WorkWave）
// ----------------------------------------------------------------------------
// 一个「工作区」= 一个项目目录；一个「任务波次」= 用户视角的一轮工作，
// 可能是单会话单轮（single_turn），也可能是主 Agent 并行派出的多个 worker
// （parallel_wave）。全部字段与 src/domain/types.ts 1:1 对齐，且逐字段宽容解码，
// 任何缺字段 / 未来新增字段都不会把整帧快照打挂。
// ============================================================================

private struct LossyDecodableElement<T: Decodable>: Decodable {
    let value: T?

    @inline(__always)
    init(from decoder: Decoder) throws {
        self.value = try? T(from: decoder)
    }
}

extension KeyedDecodingContainer {
    /// 宽容解码：缺字段、类型不认识、枚举 rawValue 未来新增 → 一律回落 nil。
    @inline(__always)
    fileprivate func tolerant<T: Decodable>(_ type: T.Type, forKey key: Key) -> T? {
        guard contains(key) else { return nil }
        guard let value = try? decodeIfPresent(type, forKey: key) else { return nil }
        return value
    }

    /// 宽容数组解码：先走零包装快路径；仅在单个元素损坏时回落逐项跳过，绝不因一条脏数据打挂整帧快照。
    @inline(__always)
    fileprivate func lossyArray<T: Decodable>(_ type: T.Type, forKey key: Key) -> [T] {
        guard contains(key) else { return [] }
        if let clean = try? decodeIfPresent([T].self, forKey: key) {
            return clean
        }
        guard let wrapped = try? decodeIfPresent([LossyDecodableElement<T>].self, forKey: key) else {
            return []
        }
        return wrapped.compactMap(\.value)
    }

    /// 可选宽容数组解码：字段缺省或为 null 时返回 nil；先走零包装快路径，存在脏元素时跳过损坏元素。
    @inline(__always)
    fileprivate func lossyOptionalArray<T: Decodable>(_ type: T.Type, forKey key: Key) -> [T]? {
        guard contains(key) else { return nil }
        if (try? decodeNil(forKey: key)) == true { return nil }
        if let clean = try? decode([T].self, forKey: key) {
            return clean
        }
        guard let wrapped = try? decodeIfPresent([LossyDecodableElement<T>].self, forKey: key) else {
            return nil
        }
        return wrapped.compactMap(\.value)
    }
}

public enum WorkWaveMode: String, Codable, Sendable, Equatable {
    case singleTurn = "single_turn"
    case parallelWave = "parallel_wave"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = WorkWaveMode(rawValue: raw) ?? .singleTurn
    }

    public var label: String {
        switch self {
        case .singleTurn: return "单轮任务"
        case .parallelWave: return "并行任务"
        }
    }
}

/// 并行波次里的一个 worker（子任务）视角摘要。
public struct WaveWorkerSummary: Codable, Sendable, Identifiable, Equatable {
    public var id: String { sessionId }

    public let sessionId: String
    public let agentType: String
    /// 该 worker 在波次里的角色："orchestrator"（主控）| "worker"（子任务）| nil（旧版 daemon）。
    public let role: String?
    public let roleTitle: String
    public let promptSnippet: String
    public let liveState: LifecycleState
    public let isRunning: Bool
    public let health: HealthLevel
    public let evidenceLevel: EvidenceLevel
    public let turnId: String?
    public let representativeEpisodeId: String?
    public let stageTitle: String?
    public let whatChanged: String?
    public let decisionNote: String?
    public let cacheHit: Bool?
    public let startedAt: Double
    public let endedAt: Double?
    public let actionCount: Int
    public let mutationCount: Int
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let microSteps: [TurnMicroStep]
    public let touchedFiles: [String]
    public let inspectedFiles: [String]
    public let steeringGuidance: SteeringGuidance?
    public let externalTask: ExternalTaskContext?
    public let stalledDetail: String?
    public let stalledActionability: String?
    public let sourcePath: String?
    public let parentSessionId: String?

    private enum CodingKeys: String, CodingKey {
        case sessionId, agentType, role, roleTitle, promptSnippet, liveState, isRunning, health
        case evidenceLevel, turnId, representativeEpisodeId, stageTitle, whatChanged
        case decisionNote, cacheHit, startedAt, endedAt, actionCount, mutationCount
        case verifyPassCount, verifyFailCount, microSteps, touchedFiles, inspectedFiles
        case steeringGuidance, externalTask, stalledDetail, stalledActionability, sourcePath
        case parentSessionId
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case multicaIssue
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let legacyContainer = try? decoder.container(keyedBy: LegacyCodingKeys.self)
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "pi"
        role = container.tolerant(String.self, forKey: .role)
        roleTitle = container.tolerant(String.self, forKey: .roleTitle) ?? ""
        promptSnippet = container.tolerant(String.self, forKey: .promptSnippet) ?? ""
        liveState = container.tolerant(LifecycleState.self, forKey: .liveState) ?? .idle
        isRunning = container.tolerant(Bool.self, forKey: .isRunning) ?? false
        health = container.tolerant(HealthLevel.self, forKey: .health) ?? .healthy
        evidenceLevel = container.tolerant(EvidenceLevel.self, forKey: .evidenceLevel) ?? .staticOnly
        turnId = container.tolerant(String.self, forKey: .turnId)
        representativeEpisodeId = container.tolerant(String.self, forKey: .representativeEpisodeId)
        stageTitle = container.tolerant(String.self, forKey: .stageTitle)
        whatChanged = container.tolerant(String.self, forKey: .whatChanged)
        decisionNote = container.tolerant(String.self, forKey: .decisionNote)
        cacheHit = container.tolerant(Bool.self, forKey: .cacheHit)
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt)
        actionCount = container.tolerant(Int.self, forKey: .actionCount) ?? 0
        mutationCount = container.tolerant(Int.self, forKey: .mutationCount) ?? 0
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        microSteps = container.tolerant([TurnMicroStep].self, forKey: .microSteps) ?? []
        touchedFiles = container.tolerant([String].self, forKey: .touchedFiles) ?? []
        inspectedFiles = container.tolerant([String].self, forKey: .inspectedFiles) ?? []
        steeringGuidance = container.tolerant(SteeringGuidance.self, forKey: .steeringGuidance)
        externalTask = container.tolerant(ExternalTaskContext.self, forKey: .externalTask)
            ?? legacyContainer?.tolerant(ExternalTaskContext.self, forKey: .multicaIssue)
        stalledDetail = container.tolerant(String.self, forKey: .stalledDetail)
        stalledActionability = container.tolerant(String.self, forKey: .stalledActionability)
        sourcePath = container.tolerant(String.self, forKey: .sourcePath)
        parentSessionId = container.tolerant(String.self, forKey: .parentSessionId)
    }

    public var isSoftSlow: Bool { liveState == .stalled && stalledActionability == "wait_for_timeout" }
    public var isHardStalled: Bool { liveState == .stalled && !isSoftSlow }

    public var durationSeconds: Double? {
        guard let endedAt else { return nil }
        return max(0, (endedAt - startedAt) / 1000.0)
    }

    /// 是不是「主控」那一行（Antigravity / Gemini 派发 Pi 子任务的编排者）。
    public var isOrchestrator: Bool { role == "orchestrator" }

    /// 状态徽章文案：进行中看实时生命体征，已结束看证据闭环（诚实口径）。
    public var statusLabel: String {
        if isRunning { return liveState.isBusy ? liveState.label : "进行中" }
        return evidenceLevel.badgeLabel
    }

    func with(liveState: LifecycleState) -> WaveWorkerSummary {
        WaveWorkerSummary(
            sessionId: sessionId,
            agentType: agentType,
            role: role,
            roleTitle: roleTitle,
            promptSnippet: promptSnippet,
            liveState: liveState,
            isRunning: isRunning,
            health: health,
            evidenceLevel: evidenceLevel,
            turnId: turnId,
            representativeEpisodeId: representativeEpisodeId,
            stageTitle: stageTitle,
            whatChanged: whatChanged,
            decisionNote: decisionNote,
            cacheHit: cacheHit,
            startedAt: startedAt,
            endedAt: endedAt,
            actionCount: actionCount,
            mutationCount: mutationCount,
            verifyPassCount: verifyPassCount,
            verifyFailCount: verifyFailCount,
            microSteps: microSteps,
            touchedFiles: touchedFiles,
            inspectedFiles: inspectedFiles,
            steeringGuidance: steeringGuidance,
            externalTask: externalTask,
            stalledDetail: liveState == .stalled ? stalledDetail : nil,
            stalledActionability: liveState == .stalled ? stalledActionability : nil,
            sourcePath: sourcePath,
            parentSessionId: parentSessionId
        )
    }

    init(
        sessionId: String,
        agentType: String,
        role: String?,
        roleTitle: String,
        promptSnippet: String,
        liveState: LifecycleState,
        isRunning: Bool,
        health: HealthLevel,
        evidenceLevel: EvidenceLevel,
        turnId: String?,
        representativeEpisodeId: String?,
        stageTitle: String?,
        whatChanged: String?,
        decisionNote: String?,
        cacheHit: Bool?,
        startedAt: Double,
        endedAt: Double?,
        actionCount: Int,
        mutationCount: Int,
        verifyPassCount: Int,
        verifyFailCount: Int,
        microSteps: [TurnMicroStep],
        touchedFiles: [String],
        inspectedFiles: [String],
        steeringGuidance: SteeringGuidance?,
        externalTask: ExternalTaskContext?,
        stalledDetail: String? = nil,
        stalledActionability: String? = nil,
        sourcePath: String? = nil,
        parentSessionId: String? = nil
    ) {
        self.sessionId = sessionId
        self.agentType = agentType
        self.role = role
        self.roleTitle = roleTitle
        self.promptSnippet = promptSnippet
        self.liveState = liveState
        self.isRunning = isRunning
        self.health = health
        self.evidenceLevel = evidenceLevel
        self.turnId = turnId
        self.representativeEpisodeId = representativeEpisodeId
        self.stageTitle = stageTitle
        self.whatChanged = whatChanged
        self.decisionNote = decisionNote
        self.cacheHit = cacheHit
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.actionCount = actionCount
        self.mutationCount = mutationCount
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.microSteps = microSteps
        self.touchedFiles = touchedFiles
        self.inspectedFiles = inspectedFiles
        self.steeringGuidance = steeringGuidance
        self.externalTask = externalTask
        self.stalledDetail = stalledDetail
        self.stalledActionability = stalledActionability
        self.sourcePath = sourcePath
        self.parentSessionId = parentSessionId
    }
}

// ============================================================================
// Context Capacity & Auto-Compaction Policy (Zero-Jargon Cross-Agent SSOT)
// ============================================================================

public enum AgentContextCapabilityTier: String, Codable, Sendable, Equatable, CaseIterable {
    case runtimeControllable = "runtime_controllable"
    case nativeConfigManaged = "native_config_managed"
    case observeOnly = "observe_only"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AgentContextCapabilityTier(rawValue: raw) ?? .observeOnly
    }
}

public enum ContextCompactPresetId: String, Codable, Sendable, Equatable, CaseIterable, Identifiable {
    case nativeDefault = "native_default"
    case compact = "compact"
    case balanced = "balanced"
    case spacious = "spacious"

    public var id: String { rawValue }

    public var displayTitle: String {
        switch self {
        case .nativeDefault: return "跟随默认"
        case .compact: return "紧凑"
        case .balanced: return "均衡"
        case .spacious: return "宽裕"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ContextCompactPresetId(rawValue: raw) ?? .nativeDefault
    }
}

public enum ContextSyncStatus: String, Codable, Sendable, Equatable, CaseIterable {
    case nativeDefault = "native_default"
    case synced = "synced"
    case pendingApply = "pending_apply"
    case conflictPreexisting = "conflict_preexisting"
    case driftedExternalEdit = "drifted_external_edit"
    case envOverridden = "env_overridden"
    case observeOnly = "observe_only"
    case error = "error"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ContextSyncStatus(rawValue: raw) ?? .nativeDefault
    }
}

public enum CompactionTriggerSource: String, Codable, Sendable, Equatable, CaseIterable {
    case manual = "manual"
    case harnessNative = "harness_native"
    case vigilAuto = "vigil_auto"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CompactionTriggerSource(rawValue: raw) ?? .harnessNative
    }
}

public struct AutoCompactReceipt: Codable, Sendable, Equatable {
    public let triggerSource: CompactionTriggerSource
    public let tokensBefore: Int
    public let tokensAfter: Int
    public let reclaimedTokens: Int
    public let reclaimedRatio: Double
    public let completedAt: Double

    public init(
        triggerSource: CompactionTriggerSource = .vigilAuto,
        tokensBefore: Int = 0,
        tokensAfter: Int = 0,
        reclaimedTokens: Int? = nil,
        reclaimedRatio: Double? = nil,
        completedAt: Double = 0
    ) {
        self.triggerSource = triggerSource
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
        let computedReclaimed = max(0, tokensBefore - tokensAfter)
        self.reclaimedTokens = reclaimedTokens ?? computedReclaimed
        self.reclaimedRatio = reclaimedRatio ?? (tokensBefore > 0 ? Double(computedReclaimed) / Double(tokensBefore) : 0)
        self.completedAt = completedAt
    }

    private enum CodingKeys: String, CodingKey {
        case triggerSource, tokensBefore, tokensAfter, reclaimedTokens, reclaimedRatio, completedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        triggerSource = container.tolerant(CompactionTriggerSource.self, forKey: .triggerSource) ?? .vigilAuto
        tokensBefore = container.tolerant(Int.self, forKey: .tokensBefore) ?? 0
        tokensAfter = container.tolerant(Int.self, forKey: .tokensAfter) ?? 0
        let computedReclaimed = max(0, tokensBefore - tokensAfter)
        reclaimedTokens = container.tolerant(Int.self, forKey: .reclaimedTokens) ?? computedReclaimed
        reclaimedRatio = container.tolerant(Double.self, forKey: .reclaimedRatio)
            ?? (tokensBefore > 0 ? Double(computedReclaimed) / Double(tokensBefore) : 0)
        completedAt = container.tolerant(Double.self, forKey: .completedAt) ?? 0
    }
}

public struct ContextPolicyPresetPreview: Codable, Sendable, Equatable, Identifiable {
    public var id: String { preset.rawValue }
    public let preset: ContextCompactPresetId
    public let label: String
    public let targetTokens: Int?
    public let targetRatio: Double?
    public let summary: String

    public init(
        preset: ContextCompactPresetId = .nativeDefault,
        label: String? = nil,
        targetTokens: Int? = nil,
        targetRatio: Double? = nil,
        summary: String = ""
    ) {
        self.preset = preset
        self.label = label ?? preset.displayTitle
        self.targetTokens = targetTokens
        self.targetRatio = targetRatio
        self.summary = summary
    }

    private enum CodingKeys: String, CodingKey {
        case preset, label, targetTokens, targetRatio, summary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedPreset = container.tolerant(ContextCompactPresetId.self, forKey: .preset) ?? .nativeDefault
        preset = decodedPreset
        label = container.tolerant(String.self, forKey: .label) ?? decodedPreset.displayTitle
        targetTokens = container.tolerant(Int.self, forKey: .targetTokens)
        targetRatio = container.tolerant(Double.self, forKey: .targetRatio)
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
    }
}

public struct AgentContextPolicyView: Codable, Sendable, Equatable, Identifiable {
    public var id: String { sourceId }
    public let sourceId: String
    public let displayName: String
    public let capabilityTier: AgentContextCapabilityTier
    public let installed: Bool
    public let selectedPreset: ContextCompactPresetId
    public let headlessPreset: ContextCompactPresetId?
    public let modelLabel: String?
    public let modelPhysicalWindow: Int?
    public let harnessEffectiveWindow: Int?
    public let configuredCeiling: Int?
    public let nativeAutoCompactTokens: Int?
    public let effectiveAutoCompactTokens: Int?
    public let effectiveAutoCompactRatio: Double?
    public let headlessAutoCompactTokens: Int?
    public let headlessAutoCompactRatio: Double?
    public let syncStatus: ContextSyncStatus
    public let configPath: String?
    public let externalValueSummary: String?
    public let canResetToBackup: Bool
    public let statusNote: String?
    public let limitExplanation: String?
    public let presetPreviews: [ContextPolicyPresetPreview]

    public init(
        sourceId: String = "",
        displayName: String = "",
        capabilityTier: AgentContextCapabilityTier = .observeOnly,
        installed: Bool = false,
        selectedPreset: ContextCompactPresetId = .nativeDefault,
        headlessPreset: ContextCompactPresetId? = nil,
        modelLabel: String? = nil,
        modelPhysicalWindow: Int? = nil,
        harnessEffectiveWindow: Int? = nil,
        configuredCeiling: Int? = nil,
        nativeAutoCompactTokens: Int? = nil,
        effectiveAutoCompactTokens: Int? = nil,
        effectiveAutoCompactRatio: Double? = nil,
        headlessAutoCompactTokens: Int? = nil,
        headlessAutoCompactRatio: Double? = nil,
        syncStatus: ContextSyncStatus = .nativeDefault,
        configPath: String? = nil,
        externalValueSummary: String? = nil,
        canResetToBackup: Bool = false,
        statusNote: String? = nil,
        limitExplanation: String? = nil,
        presetPreviews: [ContextPolicyPresetPreview] = []
    ) {
        self.sourceId = sourceId
        self.displayName = displayName
        self.capabilityTier = capabilityTier
        self.installed = installed
        self.selectedPreset = selectedPreset
        self.headlessPreset = headlessPreset
        self.modelLabel = modelLabel
        self.modelPhysicalWindow = modelPhysicalWindow
        self.harnessEffectiveWindow = harnessEffectiveWindow
        self.configuredCeiling = configuredCeiling
        self.nativeAutoCompactTokens = nativeAutoCompactTokens
        self.effectiveAutoCompactTokens = effectiveAutoCompactTokens
        self.effectiveAutoCompactRatio = effectiveAutoCompactRatio
        self.headlessAutoCompactTokens = headlessAutoCompactTokens
        self.headlessAutoCompactRatio = headlessAutoCompactRatio
        self.syncStatus = syncStatus
        self.configPath = configPath
        self.externalValueSummary = externalValueSummary
        self.canResetToBackup = canResetToBackup
        self.statusNote = statusNote
        self.limitExplanation = limitExplanation
        self.presetPreviews = presetPreviews
    }

    private enum CodingKeys: String, CodingKey {
        case sourceId, displayName, capabilityTier, installed, selectedPreset, headlessPreset
        case modelLabel, modelPhysicalWindow, harnessEffectiveWindow, configuredCeiling
        case nativeAutoCompactTokens, effectiveAutoCompactTokens, effectiveAutoCompactRatio
        case headlessAutoCompactTokens, headlessAutoCompactRatio
        case syncStatus, configPath, externalValueSummary, canResetToBackup
        case statusNote, limitExplanation, presetPreviews
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sourceId = container.tolerant(String.self, forKey: .sourceId) ?? ""
        displayName = container.tolerant(String.self, forKey: .displayName) ?? sourceId
        capabilityTier = container.tolerant(AgentContextCapabilityTier.self, forKey: .capabilityTier) ?? .observeOnly
        installed = container.tolerant(Bool.self, forKey: .installed) ?? false
        selectedPreset = container.tolerant(ContextCompactPresetId.self, forKey: .selectedPreset) ?? .nativeDefault
        headlessPreset = container.tolerant(ContextCompactPresetId.self, forKey: .headlessPreset)
        modelLabel = container.tolerant(String.self, forKey: .modelLabel)
        modelPhysicalWindow = container.tolerant(Int.self, forKey: .modelPhysicalWindow)
        harnessEffectiveWindow = container.tolerant(Int.self, forKey: .harnessEffectiveWindow)
        configuredCeiling = container.tolerant(Int.self, forKey: .configuredCeiling)
        nativeAutoCompactTokens = container.tolerant(Int.self, forKey: .nativeAutoCompactTokens)
        effectiveAutoCompactTokens = container.tolerant(Int.self, forKey: .effectiveAutoCompactTokens)
        effectiveAutoCompactRatio = container.tolerant(Double.self, forKey: .effectiveAutoCompactRatio)
        headlessAutoCompactTokens = container.tolerant(Int.self, forKey: .headlessAutoCompactTokens)
        headlessAutoCompactRatio = container.tolerant(Double.self, forKey: .headlessAutoCompactRatio)
        syncStatus = container.tolerant(ContextSyncStatus.self, forKey: .syncStatus) ?? .nativeDefault
        configPath = container.tolerant(String.self, forKey: .configPath)
        externalValueSummary = container.tolerant(String.self, forKey: .externalValueSummary)
        canResetToBackup = container.tolerant(Bool.self, forKey: .canResetToBackup) ?? false
        statusNote = container.tolerant(String.self, forKey: .statusNote)
        limitExplanation = container.tolerant(String.self, forKey: .limitExplanation)
        presetPreviews = container.lossyArray(ContextPolicyPresetPreview.self, forKey: .presetPreviews)
    }
}

public struct ContextPolicySnapshot: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let updatedAt: Double
    public let headlessDefaultPreset: ContextCompactPresetId
    public let headlessDefaultSummary: String
    public let agents: [AgentContextPolicyView]
    public let observeOnlySourceIds: [String]

    public init(
        schemaVersion: Int = 1,
        updatedAt: Double = 0,
        headlessDefaultPreset: ContextCompactPresetId = .balanced,
        headlessDefaultSummary: String = "",
        agents: [AgentContextPolicyView] = [],
        observeOnlySourceIds: [String] = []
    ) {
        self.schemaVersion = schemaVersion
        self.updatedAt = updatedAt
        self.headlessDefaultPreset = headlessDefaultPreset
        self.headlessDefaultSummary = headlessDefaultSummary
        self.agents = agents
        self.observeOnlySourceIds = observeOnlySourceIds
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion, updatedAt, headlessDefaultPreset, headlessDefaultSummary, agents, observeOnlySourceIds
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = container.tolerant(Int.self, forKey: .schemaVersion) ?? 1
        updatedAt = container.tolerant(Double.self, forKey: .updatedAt) ?? 0
        headlessDefaultPreset = container.tolerant(ContextCompactPresetId.self, forKey: .headlessDefaultPreset) ?? .balanced
        headlessDefaultSummary = container.tolerant(String.self, forKey: .headlessDefaultSummary) ?? ""
        agents = container.lossyArray(AgentContextPolicyView.self, forKey: .agents)
        observeOnlySourceIds = container.lossyArray(String.self, forKey: .observeOnlySourceIds)
    }
}

// ============================================================================
// 无头自动整理审计记录（Auto Compact Audit）
// ============================================================================

public enum AutoCompactAuditOutcome: String, Codable, Equatable, Sendable, CaseIterable {
    case succeeded = "succeeded"
    case failed = "failed"
    case timedOut = "timed_out"
    case skipped = "skipped"
    case circuitBroken = "circuit_broken"
    case unknown = "unknown"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        self = AutoCompactAuditOutcome(rawValue: raw) ?? .unknown
    }

    public var label: String {
        switch self {
        case .succeeded: return "成功"
        case .failed: return "失败"
        case .timedOut: return "超时"
        case .skipped: return "跳过"
        case .circuitBroken: return "熔断"
        case .unknown: return "未知"
        }
    }

    public var isFailureOrTimeout: Bool {
        self == .failed || self == .timedOut || self == .circuitBroken
    }

    /// 语义色调键（供 UI 层映射至调色板，保持协议模型与 SwiftUI 解耦）。
    public var semanticTone: String {
        switch self {
        case .succeeded: return "emerald"
        case .failed, .timedOut: return "coral"
        case .circuitBroken: return "amber"
        case .skipped, .unknown: return "neutral"
        }
    }
}

public struct AutoCompactAuditRecord: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let ts: Double
    public let sessionId: String
    public let agentType: String
    public let projectName: String?
    public let externalTaskIdentifier: String?
    public let triggerSource: String
    public let outcome: AutoCompactAuditOutcome
    public let skipReason: String?
    public let circuitState: String?
    public let circuitReason: String?
    public let turnIndex: Int?
    public let tokensBefore: Int?
    public let tokensAfter: Int?
    public let reclaimedTokens: Int?
    public let reclaimedRatio: Double?
    public let thresholdTokens: Int?
    public let durationMs: Double?
    public let timedOut: Bool?
    public let errorMessage: String?

    public init(
        id: String,
        ts: Double,
        sessionId: String = "",
        agentType: String = "pi",
        projectName: String? = nil,
        externalTaskIdentifier: String? = nil,
        triggerSource: String = "vigil_auto",
        outcome: AutoCompactAuditOutcome = .unknown,
        skipReason: String? = nil,
        circuitState: String? = nil,
        circuitReason: String? = nil,
        turnIndex: Int? = nil,
        tokensBefore: Int? = nil,
        tokensAfter: Int? = nil,
        reclaimedTokens: Int? = nil,
        reclaimedRatio: Double? = nil,
        thresholdTokens: Int? = nil,
        durationMs: Double? = nil,
        timedOut: Bool? = nil,
        errorMessage: String? = nil
    ) {
        self.id = id
        self.ts = ts
        self.sessionId = sessionId
        self.agentType = agentType
        self.projectName = projectName
        self.externalTaskIdentifier = externalTaskIdentifier
        self.triggerSource = triggerSource
        self.outcome = outcome
        self.skipReason = skipReason
        self.circuitState = circuitState
        self.circuitReason = circuitReason
        self.turnIndex = turnIndex
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
        self.reclaimedTokens = reclaimedTokens
        self.reclaimedRatio = reclaimedRatio
        self.thresholdTokens = thresholdTokens
        self.durationMs = durationMs
        self.timedOut = timedOut
        self.errorMessage = errorMessage
    }

    private enum CodingKeys: String, CodingKey {
        case id, ts, sessionId, agentType, projectName, externalTaskIdentifier
        case triggerSource, outcome, skipReason, circuitState, circuitReason
        case turnIndex, tokensBefore, tokensAfter, reclaimedTokens, reclaimedRatio
        case thresholdTokens, durationMs, timedOut, errorMessage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "pi"
        projectName = container.tolerant(String.self, forKey: .projectName)
        externalTaskIdentifier = container.tolerant(String.self, forKey: .externalTaskIdentifier)
        triggerSource = container.tolerant(String.self, forKey: .triggerSource) ?? "vigil_auto"
        outcome = container.tolerant(AutoCompactAuditOutcome.self, forKey: .outcome) ?? .unknown
        skipReason = container.tolerant(String.self, forKey: .skipReason)
        circuitState = container.tolerant(String.self, forKey: .circuitState)
        circuitReason = container.tolerant(String.self, forKey: .circuitReason)
        turnIndex = container.tolerant(Int.self, forKey: .turnIndex)
        tokensBefore = container.tolerant(Int.self, forKey: .tokensBefore)
        tokensAfter = container.tolerant(Int.self, forKey: .tokensAfter)
        reclaimedTokens = container.tolerant(Int.self, forKey: .reclaimedTokens)
        reclaimedRatio = container.tolerant(Double.self, forKey: .reclaimedRatio)
        thresholdTokens = container.tolerant(Int.self, forKey: .thresholdTokens)
        durationMs = container.tolerant(Double.self, forKey: .durationMs)
        timedOut = container.tolerant(Bool.self, forKey: .timedOut)
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
    }
}

public struct AutoCompactAuditSummary: Codable, Equatable, Sendable {
    public let windowDays: Int
    public let totalTriggered: Int
    public let succeededCount: Int
    public let failedCount: Int
    public let timedOutCount: Int
    public let skippedCount: Int
    public let circuitBrokenCount: Int
    public let totalReclaimedTokens: Int
    public let averageReclaimedRatio: Double?
    public let averageDurationMs: Double?
    public let lastAttemptAt: Double?

    public init(
        windowDays: Int = 14,
        totalTriggered: Int = 0,
        succeededCount: Int = 0,
        failedCount: Int = 0,
        timedOutCount: Int = 0,
        skippedCount: Int = 0,
        circuitBrokenCount: Int = 0,
        totalReclaimedTokens: Int = 0,
        averageReclaimedRatio: Double? = nil,
        averageDurationMs: Double? = nil,
        lastAttemptAt: Double? = nil
    ) {
        self.windowDays = windowDays
        self.totalTriggered = totalTriggered
        self.succeededCount = succeededCount
        self.failedCount = failedCount
        self.timedOutCount = timedOutCount
        self.skippedCount = skippedCount
        self.circuitBrokenCount = circuitBrokenCount
        self.totalReclaimedTokens = totalReclaimedTokens
        self.averageReclaimedRatio = averageReclaimedRatio
        self.averageDurationMs = averageDurationMs
        self.lastAttemptAt = lastAttemptAt
    }

    public static func empty(windowDays: Int = 14) -> AutoCompactAuditSummary {
        AutoCompactAuditSummary(windowDays: windowDays)
    }

    private enum CodingKeys: String, CodingKey {
        case windowDays, totalTriggered, succeededCount, failedCount, timedOutCount
        case skippedCount, circuitBrokenCount, totalReclaimedTokens
        case averageReclaimedRatio, averageDurationMs, lastAttemptAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        windowDays = container.tolerant(Int.self, forKey: .windowDays) ?? 14
        totalTriggered = container.tolerant(Int.self, forKey: .totalTriggered) ?? 0
        succeededCount = container.tolerant(Int.self, forKey: .succeededCount) ?? 0
        failedCount = container.tolerant(Int.self, forKey: .failedCount) ?? 0
        timedOutCount = container.tolerant(Int.self, forKey: .timedOutCount) ?? 0
        skippedCount = container.tolerant(Int.self, forKey: .skippedCount) ?? 0
        circuitBrokenCount = container.tolerant(Int.self, forKey: .circuitBrokenCount) ?? 0
        totalReclaimedTokens = container.tolerant(Int.self, forKey: .totalReclaimedTokens) ?? 0
        averageReclaimedRatio = container.tolerant(Double.self, forKey: .averageReclaimedRatio)
        averageDurationMs = container.tolerant(Double.self, forKey: .averageDurationMs)
        lastAttemptAt = container.tolerant(Double.self, forKey: .lastAttemptAt)
    }
}

public struct AutoCompactAuditSnapshot: Codable, Equatable, Sendable {
    public let schemaVersion: Int
    public let generatedAt: Double
    public let windowDays: Int
    public let summary: AutoCompactAuditSummary
    public let records: [AutoCompactAuditRecord]

    public init(
        schemaVersion: Int = 1,
        generatedAt: Double = 0,
        windowDays: Int = 14,
        summary: AutoCompactAuditSummary? = nil,
        records: [AutoCompactAuditRecord] = []
    ) {
        self.schemaVersion = schemaVersion
        self.generatedAt = generatedAt
        self.windowDays = windowDays
        self.summary = summary ?? .empty(windowDays: windowDays)
        self.records = records
    }

    public static func empty(windowDays: Int = 14) -> AutoCompactAuditSnapshot {
        AutoCompactAuditSnapshot(
            schemaVersion: 1,
            generatedAt: 0,
            windowDays: windowDays,
            summary: .empty(windowDays: windowDays),
            records: []
        )
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion, generatedAt, windowDays, summary, records
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = container.tolerant(Int.self, forKey: .schemaVersion) ?? 1
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        let decodedWindowDays = container.tolerant(Int.self, forKey: .windowDays) ?? 14
        windowDays = decodedWindowDays
        summary = container.tolerant(AutoCompactAuditSummary.self, forKey: .summary)
            ?? .empty(windowDays: decodedWindowDays)
        records = container.lossyArray(AutoCompactAuditRecord.self, forKey: .records)
    }
}

// ============================================================================
// 缓存保活审计记录（Cache Keepalive Audit）
// ============================================================================

public enum CacheKeepaliveAuditOutcome: String, Codable, Equatable, Sendable, CaseIterable {
    case hit = "hit"
    case dispatched = "dispatched"
    case missCold = "miss_cold"
    case skipped = "skipped"
    case failed = "failed"
    case unknown = "unknown"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        self = CacheKeepaliveAuditOutcome(rawValue: raw) ?? .unknown
    }

    public var label: String {
        switch self {
        case .hit: return "命中"
        case .dispatched: return "已续温"
        case .missCold: return "冷断"
        case .skipped: return "跳过"
        case .failed: return "失败"
        case .unknown: return "未知"
        }
    }

    public var isWarmed: Bool {
        self == .hit || self == .dispatched
    }

    public var isIssue: Bool {
        self == .missCold || self == .failed
    }

    /// 语义色调键（供 UI 层映射至调色板，保持协议模型与 SwiftUI 解耦）。
    public var semanticTone: String {
        switch self {
        case .hit: return "emerald"
        case .dispatched: return "sky"
        case .missCold: return "amber"
        case .failed: return "coral"
        case .skipped, .unknown: return "neutral"
        }
    }
}

public struct CacheKeepaliveAuditRecord: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let ts: Double
    public let sessionId: String
    public let agentType: String
    public let projectName: String?
    public let model: String?
    public let provider: String?
    public let capability: CacheKeepaliveCapability
    public let outcome: CacheKeepaliveAuditOutcome
    public let contextTokens: Int?
    public let cacheReadTokens: Int?
    public let uncachedInputTokens: Int?
    public let estimatedReadRatio: Double?
    public let estimatedSavedTokens: Int?
    public let pingIndex: Int?
    public let maxPings: Int?
    public let guardReason: String?
    public let errorMessage: String?

    public init(
        id: String,
        ts: Double,
        sessionId: String = "",
        agentType: String = "pi",
        projectName: String? = nil,
        model: String? = nil,
        provider: String? = nil,
        capability: CacheKeepaliveCapability = .alertOnly,
        outcome: CacheKeepaliveAuditOutcome = .unknown,
        contextTokens: Int? = nil,
        cacheReadTokens: Int? = nil,
        uncachedInputTokens: Int? = nil,
        estimatedReadRatio: Double? = nil,
        estimatedSavedTokens: Int? = nil,
        pingIndex: Int? = nil,
        maxPings: Int? = nil,
        guardReason: String? = nil,
        errorMessage: String? = nil
    ) {
        self.id = id
        self.ts = ts
        self.sessionId = sessionId
        self.agentType = agentType
        self.projectName = projectName
        self.model = model
        self.provider = provider
        self.capability = capability
        self.outcome = outcome
        self.contextTokens = contextTokens
        self.cacheReadTokens = cacheReadTokens
        self.uncachedInputTokens = uncachedInputTokens
        self.estimatedReadRatio = estimatedReadRatio
        self.estimatedSavedTokens = estimatedSavedTokens
        self.pingIndex = pingIndex
        self.maxPings = maxPings
        self.guardReason = guardReason
        self.errorMessage = errorMessage
    }

    private enum CodingKeys: String, CodingKey {
        case id, ts, sessionId, agentType, projectName, model, provider
        case capability, outcome, contextTokens, cacheReadTokens
        case uncachedInputTokens, estimatedReadRatio, estimatedSavedTokens
        case pingIndex, maxPings, guardReason, errorMessage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "pi"
        projectName = container.tolerant(String.self, forKey: .projectName)
        model = container.tolerant(String.self, forKey: .model)
        provider = container.tolerant(String.self, forKey: .provider)
        capability = container.tolerant(CacheKeepaliveCapability.self, forKey: .capability) ?? .alertOnly
        outcome = container.tolerant(CacheKeepaliveAuditOutcome.self, forKey: .outcome) ?? .unknown
        contextTokens = container.tolerant(Int.self, forKey: .contextTokens)
        cacheReadTokens = container.tolerant(Int.self, forKey: .cacheReadTokens)
        uncachedInputTokens = container.tolerant(Int.self, forKey: .uncachedInputTokens)
        estimatedReadRatio = container.tolerant(Double.self, forKey: .estimatedReadRatio)
        estimatedSavedTokens = container.tolerant(Int.self, forKey: .estimatedSavedTokens)
        pingIndex = container.tolerant(Int.self, forKey: .pingIndex)
        maxPings = container.tolerant(Int.self, forKey: .maxPings)
        guardReason = container.tolerant(String.self, forKey: .guardReason)
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
    }
}

public struct CacheKeepaliveAuditSummary: Codable, Equatable, Sendable {
    public let windowDays: Int
    public let totalRecords: Int
    public let warmedCount: Int
    public let verifiedHitCount: Int
    public let missColdCount: Int
    public let skippedCount: Int
    public let failedCount: Int
    public let totalCacheReadTokens: Int
    public let estimatedSavedTokens: Int
    public let lastWarmedAt: Double?
    public let skipReasonCounts: [String: Int]

    public init(
        windowDays: Int = 14,
        totalRecords: Int = 0,
        warmedCount: Int = 0,
        verifiedHitCount: Int = 0,
        missColdCount: Int = 0,
        skippedCount: Int = 0,
        failedCount: Int = 0,
        totalCacheReadTokens: Int = 0,
        estimatedSavedTokens: Int = 0,
        lastWarmedAt: Double? = nil,
        skipReasonCounts: [String: Int] = [:]
    ) {
        self.windowDays = windowDays
        self.totalRecords = totalRecords
        self.warmedCount = warmedCount
        self.verifiedHitCount = verifiedHitCount
        self.missColdCount = missColdCount
        self.skippedCount = skippedCount
        self.failedCount = failedCount
        self.totalCacheReadTokens = totalCacheReadTokens
        self.estimatedSavedTokens = estimatedSavedTokens
        self.lastWarmedAt = lastWarmedAt
        self.skipReasonCounts = skipReasonCounts
    }

    public static func empty(windowDays: Int = 14) -> CacheKeepaliveAuditSummary {
        CacheKeepaliveAuditSummary(windowDays: windowDays)
    }

    private enum CodingKeys: String, CodingKey {
        case windowDays, totalRecords, warmedCount, verifiedHitCount, missColdCount
        case skippedCount, failedCount, totalCacheReadTokens, estimatedSavedTokens
        case lastWarmedAt, skipReasonCounts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        windowDays = container.tolerant(Int.self, forKey: .windowDays) ?? 14
        totalRecords = container.tolerant(Int.self, forKey: .totalRecords) ?? 0
        warmedCount = container.tolerant(Int.self, forKey: .warmedCount) ?? 0
        verifiedHitCount = container.tolerant(Int.self, forKey: .verifiedHitCount) ?? 0
        missColdCount = container.tolerant(Int.self, forKey: .missColdCount) ?? 0
        skippedCount = container.tolerant(Int.self, forKey: .skippedCount) ?? 0
        failedCount = container.tolerant(Int.self, forKey: .failedCount) ?? 0
        totalCacheReadTokens = container.tolerant(Int.self, forKey: .totalCacheReadTokens) ?? 0
        estimatedSavedTokens = container.tolerant(Int.self, forKey: .estimatedSavedTokens) ?? 0
        lastWarmedAt = container.tolerant(Double.self, forKey: .lastWarmedAt)
        skipReasonCounts = (try? container.decodeIfPresent([String: Int].self, forKey: .skipReasonCounts)) ?? [:]
    }
}

public enum CacheKeepaliveSidecarStatus: String, Codable, Equatable, Sendable {
    case running
    case installedInactive = "installed_inactive"
    case notInstalled = "not_installed"
    case notApplicable = "not_applicable"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CacheKeepaliveSidecarStatus(rawValue: raw) ?? .unknown
    }
}

public struct CacheKeepaliveAuditSnapshot: Codable, Equatable, Sendable {
    public let windowDays: Int
    public let generatedAt: Double
    public let summary: CacheKeepaliveAuditSummary
    public let records: [CacheKeepaliveAuditRecord]
    public let agySidecarStatus: CacheKeepaliveSidecarStatus?
    public let agySidecarTargetDir: String?

    public init(
        windowDays: Int = 14,
        generatedAt: Double = 0,
        summary: CacheKeepaliveAuditSummary? = nil,
        records: [CacheKeepaliveAuditRecord] = [],
        agySidecarStatus: CacheKeepaliveSidecarStatus? = nil,
        agySidecarTargetDir: String? = nil
    ) {
        self.windowDays = windowDays
        self.generatedAt = generatedAt
        self.summary = summary ?? .empty(windowDays: windowDays)
        self.records = records
        self.agySidecarStatus = agySidecarStatus
        self.agySidecarTargetDir = agySidecarTargetDir
    }

    public static func empty(windowDays: Int = 14) -> CacheKeepaliveAuditSnapshot {
        CacheKeepaliveAuditSnapshot(
            windowDays: windowDays,
            generatedAt: 0,
            summary: .empty(windowDays: windowDays),
            records: [],
            agySidecarStatus: nil,
            agySidecarTargetDir: nil
        )
    }

    private enum CodingKeys: String, CodingKey {
        case windowDays, generatedAt, summary, records, agySidecarStatus, agySidecarTargetDir
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedWindowDays = container.tolerant(Int.self, forKey: .windowDays) ?? 14
        windowDays = decodedWindowDays
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        summary = container.tolerant(CacheKeepaliveAuditSummary.self, forKey: .summary)
            ?? .empty(windowDays: decodedWindowDays)
        records = container.lossyArray(CacheKeepaliveAuditRecord.self, forKey: .records)
        agySidecarStatus = try container.decodeIfPresent(CacheKeepaliveSidecarStatus.self, forKey: .agySidecarStatus)
        agySidecarTargetDir = try container.decodeIfPresent(String.self, forKey: .agySidecarTargetDir)
    }
}

// ============================================================================
// Local Loopback OTLP/HTTP Receiver Status (M9.1)
// ============================================================================

public enum OtlpReceiverState: String, Codable, Sendable, Equatable {
    case listening = "listening"
    case disabled = "disabled"
    case portConflict = "port_conflict"
    case error = "error"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = OtlpReceiverState(rawValue: raw) ?? .error
    }
}

public struct OtlpAgentActivity: Codable, Equatable, Identifiable, Sendable {
    public var id: String { agentId }
    public let agentId: String
    public let displayName: String
    public let eventCount: Int
    public let sessionCount: Int
    public let lastSeenAt: Double

    public init(
        agentId: String,
        displayName: String,
        eventCount: Int = 0,
        sessionCount: Int = 0,
        lastSeenAt: Double = 0
    ) {
        self.agentId = agentId
        self.displayName = displayName
        self.eventCount = eventCount
        self.sessionCount = sessionCount
        self.lastSeenAt = lastSeenAt
    }

    private enum CodingKeys: String, CodingKey {
        case agentId, displayName, eventCount, sessionCount, lastSeenAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedAgentId = container.tolerant(String.self, forKey: .agentId) ?? ""
        agentId = decodedAgentId
        displayName = container.tolerant(String.self, forKey: .displayName)
            ?? (decodedAgentId.isEmpty ? "Unknown Agent" : decodedAgentId)
        eventCount = container.tolerant(Int.self, forKey: .eventCount) ?? 0
        sessionCount = container.tolerant(Int.self, forKey: .sessionCount) ?? 0
        lastSeenAt = container.tolerant(Double.self, forKey: .lastSeenAt) ?? 0
    }
}

public enum OtlpToolIntegrationMechanism: String, Codable, Equatable, Sendable {
    case configFile = "config_file"
    case shellWrapper = "shell_wrapper"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = OtlpToolIntegrationMechanism(rawValue: raw) ?? .shellWrapper
    }
}

public struct OtlpToolIntegrationStatus: Codable, Equatable, Identifiable, Sendable {
    public var id: String { toolId }
    public let toolId: String
    public let displayName: String
    public let detectedOnDisk: Bool
    public let installed: Bool
    public let mechanism: OtlpToolIntegrationMechanism
    public let configPath: String
    public let configuredEndpoint: String?
    public let externalEndpoint: String?
    public let needsPortSync: Bool
    public let restartHint: String?

    public init(
        toolId: String,
        displayName: String,
        detectedOnDisk: Bool = false,
        installed: Bool = false,
        mechanism: OtlpToolIntegrationMechanism = .shellWrapper,
        configPath: String = "",
        configuredEndpoint: String? = nil,
        externalEndpoint: String? = nil,
        needsPortSync: Bool = false,
        restartHint: String? = nil
    ) {
        self.toolId = toolId
        self.displayName = displayName
        self.detectedOnDisk = detectedOnDisk
        self.installed = installed
        self.mechanism = mechanism
        self.configPath = configPath
        self.configuredEndpoint = configuredEndpoint
        self.externalEndpoint = externalEndpoint
        self.needsPortSync = needsPortSync
        self.restartHint = restartHint
    }

    private enum CodingKeys: String, CodingKey {
        case toolId, displayName, detectedOnDisk, installed, mechanism
        case configPath, configuredEndpoint, externalEndpoint, needsPortSync, restartHint
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedToolId = container.tolerant(String.self, forKey: .toolId) ?? ""
        toolId = decodedToolId
        displayName = container.tolerant(String.self, forKey: .displayName)
            ?? (decodedToolId.isEmpty ? "Unknown Tool" : decodedToolId)
        detectedOnDisk = container.tolerant(Bool.self, forKey: .detectedOnDisk) ?? false
        installed = container.tolerant(Bool.self, forKey: .installed) ?? false
        mechanism = container.tolerant(OtlpToolIntegrationMechanism.self, forKey: .mechanism) ?? .shellWrapper
        configPath = container.tolerant(String.self, forKey: .configPath) ?? ""
        configuredEndpoint = container.tolerant(String.self, forKey: .configuredEndpoint)
        externalEndpoint = container.tolerant(String.self, forKey: .externalEndpoint)
        needsPortSync = container.tolerant(Bool.self, forKey: .needsPortSync) ?? false
        restartHint = container.tolerant(String.self, forKey: .restartHint)
    }
}

public struct OtlpReceiverStatus: Codable, Equatable, Sendable {
    public static let defaultHost: String = "127.0.0.1"
    public static let defaultPort: Int = 12138

    public let enabled: Bool
    public let state: OtlpReceiverState
    public let host: String
    public let port: Int
    public let boundPort: Int?
    public let endpoint: String
    public let protocols: [String]
    public let acceptedRequests: Int
    public let processedEvents: Int
    public let deduplicatedBatches: Int
    public let lastEventAt: Double?
    public let activeAgents: [OtlpAgentActivity]
    public let integrations: [OtlpToolIntegrationStatus]
    public let errorMessage: String?

    public init(
        enabled: Bool = false,
        state: OtlpReceiverState = .disabled,
        host: String = OtlpReceiverStatus.defaultHost,
        port: Int = OtlpReceiverStatus.defaultPort,
        boundPort: Int? = nil,
        endpoint: String? = nil,
        protocols: [String] = ["http/json", "http/protobuf"],
        acceptedRequests: Int = 0,
        processedEvents: Int = 0,
        deduplicatedBatches: Int = 0,
        lastEventAt: Double? = nil,
        activeAgents: [OtlpAgentActivity] = [],
        integrations: [OtlpToolIntegrationStatus] = [],
        errorMessage: String? = nil
    ) {
        self.enabled = enabled
        self.state = state
        self.host = host
        self.port = port
        self.boundPort = boundPort
        let effectivePort = boundPort ?? port
        self.endpoint = endpoint ?? "http://\(host):\(effectivePort)"
        self.protocols = protocols
        self.acceptedRequests = acceptedRequests
        self.processedEvents = processedEvents
        self.deduplicatedBatches = deduplicatedBatches
        self.lastEventAt = lastEventAt
        self.activeAgents = activeAgents
        self.integrations = integrations
        self.errorMessage = errorMessage
    }

    public static var placeholderDisabled: OtlpReceiverStatus {
        OtlpReceiverStatus(
            enabled: false,
            state: .disabled,
            host: defaultHost,
            port: defaultPort,
            boundPort: nil,
            endpoint: "http://\(defaultHost):\(defaultPort)",
            protocols: ["http/json", "http/protobuf"]
        )
    }

    public static var defaultPreview: OtlpReceiverStatus {
        OtlpReceiverStatus(
            enabled: true,
            state: .listening,
            host: defaultHost,
            port: defaultPort,
            boundPort: defaultPort,
            endpoint: "http://\(defaultHost):\(defaultPort)",
            protocols: ["http/json", "http/protobuf"],
            acceptedRequests: 12,
            processedEvents: 48,
            deduplicatedBatches: 3,
            lastEventAt: 1_797_574_000_000,
            activeAgents: [
                OtlpAgentActivity(
                    agentId: "qwen-code",
                    displayName: "Qwen Code",
                    eventCount: 28,
                    sessionCount: 2,
                    lastSeenAt: 1_797_574_000_000
                ),
                OtlpAgentActivity(
                    agentId: "opencode",
                    displayName: "OpenCode",
                    eventCount: 20,
                    sessionCount: 1,
                    lastSeenAt: 1_797_573_980_000
                ),
            ],
            integrations: [
                OtlpToolIntegrationStatus(
                    toolId: "qwen-code",
                    displayName: "Qwen Code",
                    detectedOnDisk: true,
                    installed: true,
                    mechanism: .configFile,
                    configPath: "~/.qwen/settings.json",
                    configuredEndpoint: "http://127.0.0.1:12138",
                    externalEndpoint: nil,
                    needsPortSync: false,
                    restartHint: "重开 qwen 会话生效"
                ),
                OtlpToolIntegrationStatus(
                    toolId: "opencode",
                    displayName: "OpenCode",
                    detectedOnDisk: true,
                    installed: false,
                    mechanism: .shellWrapper,
                    configPath: "~/.vigil/bin/opencode",
                    configuredEndpoint: nil,
                    externalEndpoint: nil,
                    needsPortSync: false,
                    restartHint: "确保 ~/.vigil/bin 位于 PATH 前列"
                ),
                OtlpToolIntegrationStatus(
                    toolId: "goose",
                    displayName: "Goose",
                    detectedOnDisk: false,
                    installed: false,
                    mechanism: .shellWrapper,
                    configPath: "~/.vigil/bin/goose",
                    configuredEndpoint: nil,
                    externalEndpoint: nil,
                    needsPortSync: false,
                    restartHint: "确保 ~/.vigil/bin 位于 PATH 前列"
                ),
            ]
        )
    }

    private enum CodingKeys: String, CodingKey {
        case enabled, state, host, port, boundPort, endpoint, protocols
        case acceptedRequests, processedEvents, deduplicatedBatches, lastEventAt
        case activeAgents, integrations, errorMessage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedEnabled = container.tolerant(Bool.self, forKey: .enabled) ?? false
        enabled = decodedEnabled
        state = container.tolerant(OtlpReceiverState.self, forKey: .state)
            ?? (decodedEnabled ? .listening : .disabled)
        let decodedHost = container.tolerant(String.self, forKey: .host) ?? Self.defaultHost
        host = decodedHost
        let decodedPort = container.tolerant(Int.self, forKey: .port) ?? Self.defaultPort
        port = decodedPort
        let decodedBoundPort = container.tolerant(Int.self, forKey: .boundPort)
        boundPort = decodedBoundPort
        let effectivePort = decodedBoundPort ?? decodedPort
        endpoint = container.tolerant(String.self, forKey: .endpoint)
            ?? "http://\(decodedHost):\(effectivePort)"
        let decodedProtocols = container.lossyArray(String.self, forKey: .protocols)
        protocols = decodedProtocols.isEmpty ? ["http/json", "http/protobuf"] : decodedProtocols
        acceptedRequests = container.tolerant(Int.self, forKey: .acceptedRequests) ?? 0
        processedEvents = container.tolerant(Int.self, forKey: .processedEvents) ?? 0
        deduplicatedBatches = container.tolerant(Int.self, forKey: .deduplicatedBatches) ?? 0
        lastEventAt = container.tolerant(Double.self, forKey: .lastEventAt)
        activeAgents = container.lossyArray(OtlpAgentActivity.self, forKey: .activeAgents)
        integrations = container.lossyArray(OtlpToolIntegrationStatus.self, forKey: .integrations)
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
    }
}

// MARK: - 全本机 Hook 盘点与冲突治理 DTO

public enum LocalHookOriginKind: String, Codable, Equatable, Sendable {
    case vigil
    case userConfig = "user_config"
    case plugin
    case piExtension = "pi_extension"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "user_config"
        self = LocalHookOriginKind(rawValue: raw) ?? .userConfig
    }
}

public enum LocalHookStatus: String, Codable, Equatable, Sendable {
    case active
    case muted

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "active"
        self = LocalHookStatus(rawValue: raw) ?? .active
    }
}

public enum LocalHookRiskLevel: String, Codable, Equatable, Sendable {
    case none
    case info
    case warn
    case high

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "none"
        self = LocalHookRiskLevel(rawValue: raw) ?? .none
    }
}

public enum LocalHookMutationAction: String, Codable, Equatable, Sendable {
    case mute
    case restore
    case uninstall

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? "mute"
        self = LocalHookMutationAction(rawValue: raw) ?? .mute
    }
}

public struct LocalHookConflictInfo: Codable, Equatable, Sendable, Identifiable {
    public var id: String { code }
    public let code: String
    public let level: LocalHookRiskLevel
    public let label: String
    public let reason: String

    public init(
        code: String,
        level: LocalHookRiskLevel = .warn,
        label: String,
        reason: String
    ) {
        self.code = code
        self.level = level
        self.label = label
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey {
        case code, level, label, reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        code = container.tolerant(String.self, forKey: .code) ?? ""
        level = container.tolerant(LocalHookRiskLevel.self, forKey: .level) ?? .info
        label = container.tolerant(String.self, forKey: .label) ?? ""
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
    }
}

public struct LocalHookItem: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let agentType: String
    public let originKind: LocalHookOriginKind
    public let pluginName: String?
    public let status: LocalHookStatus
    public let isVigil: Bool
    public let events: [String]
    public let matchers: [String]
    public let commandPreview: String
    public let scriptPath: String?
    public let configPath: String
    public let displayConfigPath: String
    public let entryCount: Int
    public let riskLevel: LocalHookRiskLevel
    public let conflicts: [LocalHookConflictInfo]
    public let mutedAt: Double?
    public let canMute: Bool
    public let canUninstall: Bool
    public let note: String?

    public init(
        id: String,
        name: String,
        agentType: String,
        originKind: LocalHookOriginKind = .userConfig,
        pluginName: String? = nil,
        status: LocalHookStatus = .active,
        isVigil: Bool = false,
        events: [String] = [],
        matchers: [String] = [],
        commandPreview: String = "",
        scriptPath: String? = nil,
        configPath: String = "",
        displayConfigPath: String = "",
        entryCount: Int = 1,
        riskLevel: LocalHookRiskLevel = .none,
        conflicts: [LocalHookConflictInfo] = [],
        mutedAt: Double? = nil,
        canMute: Bool = true,
        canUninstall: Bool = true,
        note: String? = nil
    ) {
        self.id = id
        self.name = name
        self.agentType = agentType
        self.originKind = originKind
        self.pluginName = pluginName
        self.status = status
        self.isVigil = isVigil
        self.events = events
        self.matchers = matchers
        self.commandPreview = commandPreview
        self.scriptPath = scriptPath
        self.configPath = configPath
        self.displayConfigPath = displayConfigPath
        self.entryCount = entryCount
        self.riskLevel = riskLevel
        self.conflicts = conflicts
        self.mutedAt = mutedAt
        self.canMute = canMute
        self.canUninstall = canUninstall
        self.note = note
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, agentType, originKind, pluginName, status, isVigil
        case events, matchers, commandPreview, scriptPath, configPath, displayConfigPath
        case entryCount, riskLevel, conflicts, mutedAt, canMute, canUninstall, note
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? ""
        name = container.tolerant(String.self, forKey: .name) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "antigravity"
        originKind = container.tolerant(LocalHookOriginKind.self, forKey: .originKind) ?? .userConfig
        pluginName = container.tolerant(String.self, forKey: .pluginName)
        status = container.tolerant(LocalHookStatus.self, forKey: .status) ?? .active
        isVigil = container.tolerant(Bool.self, forKey: .isVigil) ?? false
        events = container.lossyArray(String.self, forKey: .events)
        matchers = container.lossyArray(String.self, forKey: .matchers)
        commandPreview = container.tolerant(String.self, forKey: .commandPreview) ?? ""
        scriptPath = container.tolerant(String.self, forKey: .scriptPath)
        configPath = container.tolerant(String.self, forKey: .configPath) ?? ""
        displayConfigPath = container.tolerant(String.self, forKey: .displayConfigPath) ?? ""
        entryCount = container.tolerant(Int.self, forKey: .entryCount) ?? 1
        riskLevel = container.tolerant(LocalHookRiskLevel.self, forKey: .riskLevel) ?? .none
        conflicts = container.lossyArray(LocalHookConflictInfo.self, forKey: .conflicts)
        mutedAt = container.tolerant(Double.self, forKey: .mutedAt)
        canMute = container.tolerant(Bool.self, forKey: .canMute) ?? !isVigil
        canUninstall = container.tolerant(Bool.self, forKey: .canUninstall) ?? !isVigil
        note = container.tolerant(String.self, forKey: .note)
    }
}

public struct LocalHooksSummary: Codable, Equatable, Sendable {
    public let totalCount: Int
    public let externalCount: Int
    public let vigilCount: Int
    public let mutedCount: Int
    public let conflictCount: Int
    public let blockingStopCount: Int

    public init(
        totalCount: Int = 0,
        externalCount: Int = 0,
        vigilCount: Int = 0,
        mutedCount: Int = 0,
        conflictCount: Int = 0,
        blockingStopCount: Int = 0
    ) {
        self.totalCount = totalCount
        self.externalCount = externalCount
        self.vigilCount = vigilCount
        self.mutedCount = mutedCount
        self.conflictCount = conflictCount
        self.blockingStopCount = blockingStopCount
    }

    private enum CodingKeys: String, CodingKey {
        case totalCount, externalCount, vigilCount, mutedCount, conflictCount, blockingStopCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalCount = container.tolerant(Int.self, forKey: .totalCount) ?? 0
        externalCount = container.tolerant(Int.self, forKey: .externalCount) ?? 0
        vigilCount = container.tolerant(Int.self, forKey: .vigilCount) ?? 0
        mutedCount = container.tolerant(Int.self, forKey: .mutedCount) ?? 0
        conflictCount = container.tolerant(Int.self, forKey: .conflictCount) ?? 0
        blockingStopCount = container.tolerant(Int.self, forKey: .blockingStopCount) ?? 0
    }
}

public struct LocalHooksSnapshot: Codable, Equatable, Sendable {
    public let scannedAt: Double
    public let summary: LocalHooksSummary
    public let items: [LocalHookItem]

    public init(
        scannedAt: Double = 0,
        summary: LocalHooksSummary = LocalHooksSummary(),
        items: [LocalHookItem] = []
    ) {
        self.scannedAt = scannedAt
        self.summary = summary
        self.items = items
    }

    private enum CodingKeys: String, CodingKey {
        case scannedAt, summary, items
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        scannedAt = container.tolerant(Double.self, forKey: .scannedAt) ?? 0
        summary = container.tolerant(LocalHooksSummary.self, forKey: .summary) ?? LocalHooksSummary()
        items = container.lossyArray(LocalHookItem.self, forKey: .items)
    }
}

public struct LocalHookMutationResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let action: LocalHookMutationAction
    public let hookId: String
    public let message: String
    public let snapshot: LocalHooksSnapshot

    public init(
        ok: Bool,
        action: LocalHookMutationAction,
        hookId: String,
        message: String,
        snapshot: LocalHooksSnapshot
    ) {
        self.ok = ok
        self.action = action
        self.hookId = hookId
        self.message = message
        self.snapshot = snapshot
    }

    private enum CodingKeys: String, CodingKey {
        case ok, action, hookId, message, snapshot
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        action = container.tolerant(LocalHookMutationAction.self, forKey: .action) ?? .mute
        hookId = container.tolerant(String.self, forKey: .hookId) ?? ""
        message = container.tolerant(String.self, forKey: .message) ?? ""
        snapshot = container.tolerant(LocalHooksSnapshot.self, forKey: .snapshot) ?? LocalHooksSnapshot()
    }
}

/// 一轮「任务波次」：单轮任务，或一个主 Agent 并行派发的一组子任务。
public struct WorkWave: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let mode: WorkWaveMode
    public let title: String
    public let summary: String
    public let decisionNote: String?
    public let userPrompt: String
    public let agentTypes: [String]
    /// 派发这一波的主控 Agent（例如 "antigravity"）；纯 Pi 波次 / 旧版 daemon 为 nil。
    public let orchestratorAgentType: String?
    public let startedAt: Double
    public let endedAt: Double?
    public let isRunning: Bool
    public let runningWorkerCount: Int
    public let totalWorkerCount: Int
    public let health: HealthLevel
    public let evidenceLevel: EvidenceLevel
    public let actionCount: Int
    public let mutationCount: Int
    public let verifyPassCount: Int
    public let verifyFailCount: Int
    public let touchedFiles: [String]
    public let inspectedFiles: [String]
    public let primarySessionId: String
    public let primaryTurnId: String?
    public let turnNumber: Int?
    public let dominantPhase: EpisodePhase
    public let microSteps: [TurnMicroStep]
    public let cacheHit: Bool?
    public let workers: [WaveWorkerSummary]
    public let steeringGuidance: SteeringGuidance?
    /// 具象关键节点流程（v0.7，取代彩虹计数条）。旧版 daemon 不发 → nil。
    public let timeline: [TurnTimelineStep]?
    /// 0-Token 代码级改动汇总（v0.7）。旧版 daemon 不发 → nil。
    public let codeChanges: [FileChangeSummary]?
    /// 会话内置 subagent 活动（v0.7）。旧版 daemon 不发 → nil。
    public let subagents: [SubagentActivity]?
    /// 当前步骤开始时间（毫秒时间戳），用于实时「已耗时」计时与卡住提示。
    public let currentStepStartedAt: Double?
    /// 当前步骤的简短人话标签。
    public let currentStepLabel: String?
    /// 主动告警横幅文案（卡住 / 报错循环 / 等待确认），空则卡片不占位。
    public let activeAlertBanner: String?
    /// v1.0：运行中 0-Token 中文进度广播。旧版 daemon 不发该字段 → nil。
    public let liveProgressNote: String?
    /// v1.0：0-Token 结构化任务清单步骤。旧版 daemon 不发该字段 → nil。
    public let planSteps: [PlanStepItem]?
    /// v1.1：结束态三秒交付质检单。旧版 daemon 不发该字段 → nil。
    public let deliveryReceipt: DeliveryReceipt?
    /// v1.1：运行期高精度护栏告警。旧版 daemon 不发该字段 → nil。
    public let activeGuardrail: GuardrailAlert?
    /// v1.2：波次内并发文件撞车明细。旧版 daemon 不发该字段 → nil。
    public let fileConflicts: [FileConflictDetail]?
    /// v1.2：结束态 0-Token Markdown 交付 / PR 交接摘要。旧版 daemon 不发该字段 → nil。
    public let handoffSummary: String?
    /// v1.4：声明式仓库规则 / 红线违约条目。旧版 daemon 不发该字段 → nil。
    public let policyViolations: [PolicyViolationItem]?
    /// 跨会话历史踩坑命中。旧版 daemon 不发该字段 → nil。
    public let historicalTrap: HistoricalTrapMatch?
    /// 0-Token 异常/静默停机归因。旧版 daemon 或正常完成不发该字段 → nil。
    public let stopAttribution: StopAttribution?
    /// 外部无头任务上下文。旧版 daemon 不发该字段 → nil。
    public let externalTask: ExternalTaskContext?
    /// 本波次是否已有「落地」的 AI 解读（DeepSeek 叙事）。
    /// - `true`：`title` / `summary` / `decisionNote` 是 AI 产出的真实解读；
    /// - `false` / `nil`：仍是 0-Token 本地模式（旧版 daemon 完全不发该字段），
    ///   此时 `title` 往往只是复读用户提问，UI 绝不能据此声称「已解读」。
    public let hasAiNarrative: Bool?
    /// 实时 Token 开销与上下文水位遥测。旧版 daemon 不发该字段 → nil。
    public let liveTelemetry: WaveLiveTelemetry?
    /// 会话长寿与膨胀体检报告。旧版 daemon 不发该字段 → nil。
    public let sessionHygiene: SessionHygieneReport?
    /// 静默风险与 20/80 重点复核报告。旧版 daemon 不发该字段 → nil。
    public let silentRisk: SilentRiskReport?
    /// Phase 3 (P5): 本轮波次变更快照与一键回退状态。旧版 daemon 不发该字段 → nil。
    public let checkpoint: WaveCheckpointInfo?
    /// Phase 5: 执行面标识（交互式 vs 无窗编排托管）。旧版 daemon 不发该字段 → nil。
    public let executionSurface: ExecutionSurface?
    /// Phase 5: 无窗任务排队的在途实时纠偏摘要。旧版 daemon 不发该字段 → nil。
    public let pendingHeadlessSteering: PendingHeadlessSteeringSummary?
    /// Phase 6A: 当前波次的实时微调 / 急停能力声明。旧版 daemon 不发该字段 → nil。
    public let steeringCapabilities: WaveSteeringCapabilities?
    /// Phase 6B: Worktree 隔离元数据。旧版 daemon 不发该字段 → nil。
    public let worktreeMeta: WorktreeMeta?
    /// Phase 6B: 同仓兄弟 Worktree 触及相同文件的柔和提示列表。旧版 daemon 不发该字段 → nil。
    public let siblingWorktreeOverlaps: [SiblingWorktreeOverlap]?
    /// 来源会话本地文件路径（由 daemon 透传）。旧版 daemon 不发该字段 → nil。
    public let primarySourcePath: String?
    /// Milestone 6: 多导联因果拓扑树与跨 Agent 验真报告。旧版 daemon 不发该字段 → nil。
    public let topology: AgentTopologyTree?
    /// 回合收尾自动整理上下文的减负回执（仅投影渲染，旧版 daemon 不发 → nil）。
    public let autoCompactReceipt: AutoCompactReceipt?
    /// M10.2: 跨 Worktree / 跨 Agent 导出接口契约破坏性变更冲突列表。旧版 daemon 不发 → nil。
    public let contractConflicts: [ContractConflictDetail]?
    /// 清单完备性闸门：跨 Turn 高水位任务清单审计与逐项豁免状态。旧版 daemon 不发 → nil。
    public let checklistAudit: ChecklistCompletionAudit?
    /// 多仓提示：本波次涉及/引用的额外仓库根目录路径列表。旧版 daemon 不发 → nil。
    public let referencedRepoRoots: [String]?

    private enum CodingKeys: String, CodingKey {
        case id, mode, title, summary, decisionNote, userPrompt, agentTypes, orchestratorAgentType
        case startedAt, endedAt
        case isRunning, runningWorkerCount, totalWorkerCount, health, evidenceLevel
        case actionCount, mutationCount, verifyPassCount, verifyFailCount, touchedFiles
        case inspectedFiles, primarySessionId, primaryTurnId, turnNumber, dominantPhase
        case microSteps, cacheHit, workers, steeringGuidance, hasAiNarrative
        case timeline, codeChanges, subagents, currentStepStartedAt, currentStepLabel
        case activeAlertBanner, liveProgressNote, planSteps, deliveryReceipt, activeGuardrail
        case fileConflicts, handoffSummary, policyViolations, historicalTrap, stopAttribution
        case externalTask, liveTelemetry, sessionHygiene, silentRisk, checkpoint
        case executionSurface, pendingHeadlessSteering, steeringCapabilities, worktreeMeta
        case siblingWorktreeOverlaps, primarySourcePath, topology, autoCompactReceipt, contractConflicts
        case checklistAudit, referencedRepoRoots
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case multicaIssue
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let legacyContainer = try? decoder.container(keyedBy: LegacyCodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        mode = container.tolerant(WorkWaveMode.self, forKey: .mode) ?? .singleTurn
        title = container.tolerant(String.self, forKey: .title) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        decisionNote = container.tolerant(String.self, forKey: .decisionNote)
        userPrompt = container.tolerant(String.self, forKey: .userPrompt) ?? ""
        agentTypes = container.tolerant([String].self, forKey: .agentTypes) ?? []
        orchestratorAgentType = container.tolerant(String.self, forKey: .orchestratorAgentType)
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt)
        isRunning = container.tolerant(Bool.self, forKey: .isRunning) ?? false
        runningWorkerCount = container.tolerant(Int.self, forKey: .runningWorkerCount) ?? 0
        totalWorkerCount = container.tolerant(Int.self, forKey: .totalWorkerCount) ?? 0
        health = container.tolerant(HealthLevel.self, forKey: .health) ?? .healthy
        evidenceLevel = container.tolerant(EvidenceLevel.self, forKey: .evidenceLevel) ?? .staticOnly
        actionCount = container.tolerant(Int.self, forKey: .actionCount) ?? 0
        mutationCount = container.tolerant(Int.self, forKey: .mutationCount) ?? 0
        verifyPassCount = container.tolerant(Int.self, forKey: .verifyPassCount) ?? 0
        verifyFailCount = container.tolerant(Int.self, forKey: .verifyFailCount) ?? 0
        touchedFiles = container.tolerant([String].self, forKey: .touchedFiles) ?? []
        inspectedFiles = container.tolerant([String].self, forKey: .inspectedFiles) ?? []
        primarySessionId = container.tolerant(String.self, forKey: .primarySessionId) ?? ""
        primaryTurnId = container.tolerant(String.self, forKey: .primaryTurnId)
        turnNumber = container.tolerant(Int.self, forKey: .turnNumber)
        dominantPhase = container.tolerant(EpisodePhase.self, forKey: .dominantPhase) ?? .exploring
        microSteps = container.tolerant([TurnMicroStep].self, forKey: .microSteps) ?? []
        cacheHit = container.tolerant(Bool.self, forKey: .cacheHit)
        workers = container.tolerant([WaveWorkerSummary].self, forKey: .workers) ?? []
        steeringGuidance = container.tolerant(SteeringGuidance.self, forKey: .steeringGuidance)
        hasAiNarrative = container.tolerant(Bool.self, forKey: .hasAiNarrative)
        // v0.7 新增：旧版 daemon 完全不发这些字段，全部回落 nil（UI 优雅降级）。
        timeline = container.tolerant([TurnTimelineStep].self, forKey: .timeline)
        codeChanges = container.tolerant([FileChangeSummary].self, forKey: .codeChanges)
        subagents = container.tolerant([SubagentActivity].self, forKey: .subagents)
        currentStepStartedAt = container.tolerant(Double.self, forKey: .currentStepStartedAt)
        currentStepLabel = container.tolerant(String.self, forKey: .currentStepLabel)
        activeAlertBanner = container.tolerant(String.self, forKey: .activeAlertBanner)
        // v1.0 新增：长任务进度广播与清单进度，旧版 daemon 不发 → nil。
        liveProgressNote = container.tolerant(String.self, forKey: .liveProgressNote)
        planSteps = container.tolerant([PlanStepItem].self, forKey: .planSteps)
        // v1.1 新增：交付质检单与高精度运行期护栏，旧版 daemon 不发 → nil。
        deliveryReceipt = container.tolerant(DeliveryReceipt.self, forKey: .deliveryReceipt)
        activeGuardrail = container.tolerant(GuardrailAlert.self, forKey: .activeGuardrail)
        // v1.2 新增：波次文件撞车明细与 0-Token 交接摘要，旧版 daemon 不发 → nil。
        fileConflicts = container.tolerant([FileConflictDetail].self, forKey: .fileConflicts)
        handoffSummary = container.tolerant(String.self, forKey: .handoffSummary)
        // v1.4 新增：声明式仓库规则与红线违约列表，旧版 daemon 不发 → nil。
        policyViolations = container.tolerant([PolicyViolationItem].self, forKey: .policyViolations)
        // 跨会话历史踩坑命中，旧版 daemon 不发 → nil。
        historicalTrap = container.tolerant(HistoricalTrapMatch.self, forKey: .historicalTrap)
        // 0-Token 异常/静默停机归因，旧版 daemon 或正常完成不发 → nil。
        stopAttribution = container.tolerant(StopAttribution.self, forKey: .stopAttribution)
        externalTask = container.tolerant(ExternalTaskContext.self, forKey: .externalTask)
            ?? legacyContainer?.tolerant(ExternalTaskContext.self, forKey: .multicaIssue)
        liveTelemetry = container.tolerant(WaveLiveTelemetry.self, forKey: .liveTelemetry)
        sessionHygiene = container.tolerant(SessionHygieneReport.self, forKey: .sessionHygiene)
        silentRisk = container.tolerant(SilentRiskReport.self, forKey: .silentRisk)
        checkpoint = container.tolerant(WaveCheckpointInfo.self, forKey: .checkpoint)
        executionSurface = container.tolerant(ExecutionSurface.self, forKey: .executionSurface)
        pendingHeadlessSteering = container.tolerant(PendingHeadlessSteeringSummary.self, forKey: .pendingHeadlessSteering)
        steeringCapabilities = container.tolerant(WaveSteeringCapabilities.self, forKey: .steeringCapabilities)
        worktreeMeta = container.tolerant(WorktreeMeta.self, forKey: .worktreeMeta)
        siblingWorktreeOverlaps = container.lossyOptionalArray(SiblingWorktreeOverlap.self, forKey: .siblingWorktreeOverlaps)
        primarySourcePath = container.tolerant(String.self, forKey: .primarySourcePath)
        topology = container.tolerant(AgentTopologyTree.self, forKey: .topology)
        autoCompactReceipt = container.tolerant(AutoCompactReceipt.self, forKey: .autoCompactReceipt)
        if let decodedConflicts = container.lossyOptionalArray(ContractConflictDetail.self, forKey: .contractConflicts),
           !decodedConflicts.isEmpty {
            contractConflicts = decodedConflicts
        } else {
            contractConflicts = nil
        }
        checklistAudit = container.tolerant(ChecklistCompletionAudit.self, forKey: .checklistAudit)
        referencedRepoRoots = container.lossyOptionalArray(String.self, forKey: .referencedRepoRoots)
    }

    public var isHeadlessOrchestrated: Bool {
        executionSurface == .headlessOrchestrated || externalTask != nil
    }

    public var canSoftInjectSteering: Bool {
        steeringCapabilities?.canSoftInject ?? isHeadlessOrchestrated
    }

    public var canHardBrakeSteering: Bool {
        steeringCapabilities?.canHardBrake ?? isHeadlessOrchestrated
    }

    public var canStopAutoBlock: Bool {
        steeringCapabilities?.canStopAutoBlock ?? false
    }

    public var preferredDeliveryAction: String? {
        steeringCapabilities?.preferredDeliveryAction
    }

    public var supportsLiveSteering: Bool {
        canSoftInjectSteering || canHardBrakeSteering
    }

    /// 是否真的跑过并落地了 AI 解读（`nil` / `false` 都算没跑过）。
    public var hasRealAiNarrative: Bool { hasAiNarrative == true }

    public var durationSeconds: Double? {
        guard let endedAt else { return nil }
        return max(0, (endedAt - startedAt) / 1000.0)
    }

    public var completedWorkerCount: Int {
        workers.reduce(into: 0) { count, worker in
            if !worker.isRunning { count += 1 }
        }
    }

    /// 这一波是否由「主控 Agent + Pi 子任务」协作完成。
    /// 新版 daemon 直接下发 orchestratorAgentType，旧版 / 纯 Pi 波次回落到 worker.role 推断。
    public var isOrchestrated: Bool {
        if let type = orchestratorAgentType, !type.isEmpty { return true }
        return workers.contains(where: \.isOrchestrator)
    }

    /// 真正的并行子任务（不含主控那一行）。
    public var childWorkers: [WaveWorkerSummary] {
        workers.filter { !$0.isOrchestrator }
    }

    /// 主控那一行（没有主控时返回 nil）。
    public var orchestratorWorker: WaveWorkerSummary? {
        workers.first(where: \.isOrchestrator)
    }

    /// 波次里所有 worker 实际改动过的文件去重数（把主会话与各 worker 的改动并起来，
    /// 不漏掉任何一个并行子任务的成果）。
    public var effectiveTouchedFileCount: Int {
        var paths = Set(touchedFiles)
        for worker in workers {
            paths.formUnion(worker.touchedFiles)
        }
        return paths.count
    }

    public var renderableMicroSteps: [TurnMicroStep] {
        microSteps.filter(\.isRenderable)
    }

    /// 并行波次里最值得盯的那个 worker 的实时叙事（进行中优先）。
    public var liveWorkerNarrative: String? {
        let live = workers.first { $0.isRunning && !($0.stageTitle ?? "").isEmpty }
        if let title = live?.stageTitle { return title }
        return workers.first { !($0.stageTitle ?? "").isEmpty }?.stageTitle
    }

    /// 运行中波次的活跃 worker 状态集（排除已完结子任务的历史状态，防止污染运行中主卡）。
    public var activeWorkerStates: [LifecycleState] {
        let active = workers.filter {
            $0.isRunning || $0.liveState == .stalled || $0.liveState == .waitingUser
        }.map(\.liveState)
        return active.isEmpty ? workers.map(\.liveState) : active
    }

    public var hasWaitingUser: Bool { isRunning && activeWorkerStates.contains(.waitingUser) }

    /// 卡片内是否确实渲染了红色级异常（硬不变量：顶栏/刘海亮红点 ⇔ 点进卡片必有红框解释）。
    public func hasVisibleRedAlert(workspaceHasConflicts: Bool = false) -> Bool {
        if isRunning {
            if workspaceHasConflicts || !(fileConflicts ?? []).isEmpty { return true }
            if (policyViolations ?? []).contains(where: \.isRed) { return true }
            if activeGuardrail?.isRed == true { return true }
            return false
        }
        let hasHardStalledState = health == .alert
            && (workers.contains(where: \.isHardStalled)
                || (workers.map(\.liveState).contains(.stalled) && !workers.contains(where: \.isSoftSlow)))
        if activeGuardrail?.code == "stalled"
            && activeGuardrail?.isRed == true
            && hasHardStalledState {
            return true
        }
        if deliveryReceipt?.isFailingExit == true { return true }
        if let attr = stopAttribution, attr.isLlmFault && attr.isRed { return true }
        if let audit = checklistAudit, audit.isGateViolated, audit.failedCount > 0 { return true }
        return false
    }

    /// 卡片内是否确实存在琥珀色级提示或待确认状态。
    public var hasVisibleAmberAlert: Bool {
        if isRunning {
            if (policyViolations ?? []).contains(where: { !$0.isRed }) { return true }
            if activeGuardrail?.isAmber == true { return true }
            if activeWorkerStates.contains(.waitingUser) { return true }
            return false
        }
        if deliveryReceipt?.isUnverifiedMutation == true { return true }
        if let attr = stopAttribution, attr.isLlmFault && !attr.isRed { return true }
        if let audit = checklistAudit, audit.isGateViolated, audit.failedCount == 0 { return true }
        return false
    }

    func with(workers: [WaveWorkerSummary], activeAlertBanner: String?) -> WorkWave {
        WorkWave(
            id: id,
            mode: mode,
            title: title,
            summary: summary,
            decisionNote: decisionNote,
            userPrompt: userPrompt,
            agentTypes: agentTypes,
            orchestratorAgentType: orchestratorAgentType,
            startedAt: startedAt,
            endedAt: endedAt,
            isRunning: isRunning,
            runningWorkerCount: runningWorkerCount,
            totalWorkerCount: totalWorkerCount,
            health: health,
            evidenceLevel: evidenceLevel,
            actionCount: actionCount,
            mutationCount: mutationCount,
            verifyPassCount: verifyPassCount,
            verifyFailCount: verifyFailCount,
            touchedFiles: touchedFiles,
            inspectedFiles: inspectedFiles,
            primarySessionId: primarySessionId,
            primaryTurnId: primaryTurnId,
            turnNumber: turnNumber,
            dominantPhase: dominantPhase,
            microSteps: microSteps,
            cacheHit: cacheHit,
            workers: workers,
            steeringGuidance: steeringGuidance,
            timeline: timeline,
            codeChanges: codeChanges,
            subagents: subagents,
            currentStepStartedAt: currentStepStartedAt,
            currentStepLabel: currentStepLabel,
            activeAlertBanner: activeAlertBanner,
            liveProgressNote: liveProgressNote,
            planSteps: planSteps,
            deliveryReceipt: deliveryReceipt,
            activeGuardrail: activeGuardrail,
            fileConflicts: fileConflicts,
            handoffSummary: handoffSummary,
            policyViolations: policyViolations,
            historicalTrap: historicalTrap,
            stopAttribution: stopAttribution,
            externalTask: externalTask,
            hasAiNarrative: hasAiNarrative,
            liveTelemetry: liveTelemetry,
            sessionHygiene: sessionHygiene,
            silentRisk: silentRisk,
            checkpoint: checkpoint,
            executionSurface: executionSurface,
            pendingHeadlessSteering: pendingHeadlessSteering,
            steeringCapabilities: steeringCapabilities,
            worktreeMeta: worktreeMeta,
            siblingWorktreeOverlaps: siblingWorktreeOverlaps,
            primarySourcePath: primarySourcePath,
            topology: topology,
            autoCompactReceipt: autoCompactReceipt,
            contractConflicts: contractConflicts,
            checklistAudit: checklistAudit,
            referencedRepoRoots: referencedRepoRoots
        )
    }

    init(
        id: String,
        mode: WorkWaveMode,
        title: String,
        summary: String,
        decisionNote: String?,
        userPrompt: String,
        agentTypes: [String],
        orchestratorAgentType: String?,
        startedAt: Double,
        endedAt: Double?,
        isRunning: Bool,
        runningWorkerCount: Int,
        totalWorkerCount: Int,
        health: HealthLevel,
        evidenceLevel: EvidenceLevel,
        actionCount: Int,
        mutationCount: Int,
        verifyPassCount: Int,
        verifyFailCount: Int,
        touchedFiles: [String],
        inspectedFiles: [String],
        primarySessionId: String,
        primaryTurnId: String?,
        turnNumber: Int?,
        dominantPhase: EpisodePhase,
        microSteps: [TurnMicroStep],
        cacheHit: Bool?,
        workers: [WaveWorkerSummary],
        steeringGuidance: SteeringGuidance?,
        timeline: [TurnTimelineStep]?,
        codeChanges: [FileChangeSummary]?,
        subagents: [SubagentActivity]?,
        currentStepStartedAt: Double?,
        currentStepLabel: String?,
        activeAlertBanner: String?,
        liveProgressNote: String?,
        planSteps: [PlanStepItem]?,
        deliveryReceipt: DeliveryReceipt?,
        activeGuardrail: GuardrailAlert?,
        fileConflicts: [FileConflictDetail]?,
        handoffSummary: String?,
        policyViolations: [PolicyViolationItem]?,
        historicalTrap: HistoricalTrapMatch?,
        stopAttribution: StopAttribution?,
        externalTask: ExternalTaskContext?,
        hasAiNarrative: Bool?,
        liveTelemetry: WaveLiveTelemetry? = nil,
        sessionHygiene: SessionHygieneReport? = nil,
        silentRisk: SilentRiskReport? = nil,
        checkpoint: WaveCheckpointInfo? = nil,
        executionSurface: ExecutionSurface? = nil,
        pendingHeadlessSteering: PendingHeadlessSteeringSummary? = nil,
        steeringCapabilities: WaveSteeringCapabilities? = nil,
        worktreeMeta: WorktreeMeta? = nil,
        siblingWorktreeOverlaps: [SiblingWorktreeOverlap]? = nil,
        primarySourcePath: String? = nil,
        topology: AgentTopologyTree? = nil,
        autoCompactReceipt: AutoCompactReceipt? = nil,
        contractConflicts: [ContractConflictDetail]? = nil,
        checklistAudit: ChecklistCompletionAudit? = nil,
        referencedRepoRoots: [String]? = nil
    ) {
        self.id = id
        self.mode = mode
        self.title = title
        self.summary = summary
        self.decisionNote = decisionNote
        self.userPrompt = userPrompt
        self.agentTypes = agentTypes
        self.orchestratorAgentType = orchestratorAgentType
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.isRunning = isRunning
        self.runningWorkerCount = runningWorkerCount
        self.totalWorkerCount = totalWorkerCount
        self.health = health
        self.evidenceLevel = evidenceLevel
        self.actionCount = actionCount
        self.mutationCount = mutationCount
        self.verifyPassCount = verifyPassCount
        self.verifyFailCount = verifyFailCount
        self.touchedFiles = touchedFiles
        self.inspectedFiles = inspectedFiles
        self.primarySessionId = primarySessionId
        self.primaryTurnId = primaryTurnId
        self.turnNumber = turnNumber
        self.dominantPhase = dominantPhase
        self.microSteps = microSteps
        self.cacheHit = cacheHit
        self.workers = workers
        self.steeringGuidance = steeringGuidance
        self.timeline = timeline
        self.codeChanges = codeChanges
        self.subagents = subagents
        self.currentStepStartedAt = currentStepStartedAt
        self.currentStepLabel = currentStepLabel
        self.activeAlertBanner = activeAlertBanner
        self.liveProgressNote = liveProgressNote
        self.planSteps = planSteps
        self.deliveryReceipt = deliveryReceipt
        self.activeGuardrail = activeGuardrail
        self.fileConflicts = fileConflicts
        self.handoffSummary = handoffSummary
        self.policyViolations = policyViolations
        self.historicalTrap = historicalTrap
        self.stopAttribution = stopAttribution
        self.externalTask = externalTask
        self.hasAiNarrative = hasAiNarrative
        self.liveTelemetry = liveTelemetry
        self.sessionHygiene = sessionHygiene
        self.silentRisk = silentRisk
        self.checkpoint = checkpoint
        self.executionSurface = executionSurface
        self.pendingHeadlessSteering = pendingHeadlessSteering
        self.steeringCapabilities = steeringCapabilities
        self.worktreeMeta = worktreeMeta
        self.siblingWorktreeOverlaps = siblingWorktreeOverlaps
        self.primarySourcePath = primarySourcePath
        self.topology = topology
        self.autoCompactReceipt = autoCompactReceipt
        self.contractConflicts = contractConflicts
        self.checklistAudit = checklistAudit
        self.referencedRepoRoots = referencedRepoRoots
    }
}

// ============================================================================
// 清单完备性闸门 DTO（高水位任务账本与逐项豁免）
// ============================================================================

public struct ChecklistLedgerItemDTO: Codable, Equatable, Identifiable, Sendable {
    public var id: String { itemId }

    public let itemId: String
    public let title: String
    public let rawStatus: String
    public let confirmation: String
    public let droppedReason: String?
    public let sourceTool: String?
    public let firstSeenTurnIndex: Int
    public let lastSeenTurnIndex: Int
    public let firstSeenAt: Double
    public let lastUpdatedAt: Double
    public let waivedAt: Double?
    public let waivedNote: String?

    public var isWaived: Bool { confirmation == "waived" }
    public var isDone: Bool { rawStatus == "done" || confirmation == "confirmed_done" }
    public var isResolved: Bool { isDone || isWaived }
    public var isDropped: Bool { rawStatus == "dropped" && !isWaived }
    public var isFailed: Bool { rawStatus == "failed" && !isWaived }
    public var isUnconfirmedSkipped: Bool { rawStatus == "skipped" && !isWaived }
    public var isInProgress: Bool { rawStatus == "in_progress" && !isWaived }

    private enum CodingKeys: String, CodingKey {
        case itemId, title, rawStatus, confirmation, droppedReason, sourceTool
        case firstSeenTurnIndex, lastSeenTurnIndex, firstSeenAt, lastUpdatedAt
        case waivedAt, waivedNote
    }

    public init(
        itemId: String,
        title: String,
        rawStatus: String,
        confirmation: String = "unconfirmed",
        droppedReason: String? = nil,
        sourceTool: String? = nil,
        firstSeenTurnIndex: Int = 0,
        lastSeenTurnIndex: Int = 0,
        firstSeenAt: Double = 0,
        lastUpdatedAt: Double = 0,
        waivedAt: Double? = nil,
        waivedNote: String? = nil
    ) {
        self.itemId = itemId
        self.title = title
        self.rawStatus = rawStatus
        self.confirmation = confirmation
        self.droppedReason = droppedReason
        self.sourceTool = sourceTool
        self.firstSeenTurnIndex = firstSeenTurnIndex
        self.lastSeenTurnIndex = lastSeenTurnIndex
        self.firstSeenAt = firstSeenAt
        self.lastUpdatedAt = lastUpdatedAt
        self.waivedAt = waivedAt
        self.waivedNote = waivedNote
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        itemId = container.tolerant(String.self, forKey: .itemId) ?? UUID().uuidString
        title = container.tolerant(String.self, forKey: .title) ?? ""
        rawStatus = container.tolerant(String.self, forKey: .rawStatus) ?? "pending"
        confirmation = container.tolerant(String.self, forKey: .confirmation) ?? "unconfirmed"
        droppedReason = container.tolerant(String.self, forKey: .droppedReason)
        sourceTool = container.tolerant(String.self, forKey: .sourceTool)
        firstSeenTurnIndex = container.tolerant(Int.self, forKey: .firstSeenTurnIndex) ?? 0
        lastSeenTurnIndex = container.tolerant(Int.self, forKey: .lastSeenTurnIndex) ?? firstSeenTurnIndex
        firstSeenAt = container.tolerant(Double.self, forKey: .firstSeenAt) ?? 0
        lastUpdatedAt = container.tolerant(Double.self, forKey: .lastUpdatedAt) ?? firstSeenAt
        waivedAt = container.tolerant(Double.self, forKey: .waivedAt)
        waivedNote = container.tolerant(String.self, forKey: .waivedNote)
    }
}

public struct ChecklistCompletionAudit: Codable, Equatable, Sendable {
    public let highWaterTotal: Int
    public let resolvedCount: Int
    public let unresolvedCount: Int
    public let unfinishedCount: Int
    public let failedCount: Int
    public let unconfirmedSkippedCount: Int
    public let droppedCount: Int
    public let waivedCount: Int
    public let autoBlockCount: Int
    public let isGateViolated: Bool
    public let items: [ChecklistLedgerItemDTO]
    public let summary: String
    public let followUpPrompt: String?
    public let traceId: String?

    private enum CodingKeys: String, CodingKey {
        case highWaterTotal, resolvedCount, unresolvedCount, unfinishedCount, failedCount
        case unconfirmedSkippedCount, droppedCount, waivedCount, autoBlockCount
        case isGateViolated, items, summary, followUpPrompt, traceId
    }

    public init(
        highWaterTotal: Int,
        resolvedCount: Int,
        unresolvedCount: Int,
        unfinishedCount: Int = 0,
        failedCount: Int = 0,
        unconfirmedSkippedCount: Int = 0,
        droppedCount: Int = 0,
        waivedCount: Int = 0,
        autoBlockCount: Int = 0,
        isGateViolated: Bool,
        items: [ChecklistLedgerItemDTO],
        summary: String,
        followUpPrompt: String? = nil,
        traceId: String? = nil
    ) {
        self.highWaterTotal = highWaterTotal
        self.resolvedCount = resolvedCount
        self.unresolvedCount = unresolvedCount
        self.unfinishedCount = unfinishedCount
        self.failedCount = failedCount
        self.unconfirmedSkippedCount = unconfirmedSkippedCount
        self.droppedCount = droppedCount
        self.waivedCount = waivedCount
        self.autoBlockCount = autoBlockCount
        self.isGateViolated = isGateViolated
        self.items = items
        self.summary = summary
        self.followUpPrompt = followUpPrompt
        self.traceId = traceId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        highWaterTotal = container.tolerant(Int.self, forKey: .highWaterTotal) ?? 0
        resolvedCount = container.tolerant(Int.self, forKey: .resolvedCount) ?? 0
        unresolvedCount = container.tolerant(Int.self, forKey: .unresolvedCount) ?? 0
        unfinishedCount = container.tolerant(Int.self, forKey: .unfinishedCount) ?? 0
        failedCount = container.tolerant(Int.self, forKey: .failedCount) ?? 0
        unconfirmedSkippedCount = container.tolerant(Int.self, forKey: .unconfirmedSkippedCount) ?? 0
        droppedCount = container.tolerant(Int.self, forKey: .droppedCount) ?? 0
        waivedCount = container.tolerant(Int.self, forKey: .waivedCount) ?? 0
        autoBlockCount = container.tolerant(Int.self, forKey: .autoBlockCount) ?? 0
        isGateViolated = container.tolerant(Bool.self, forKey: .isGateViolated) ?? false
        items = container.lossyOptionalArray(ChecklistLedgerItemDTO.self, forKey: .items) ?? []
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        followUpPrompt = container.tolerant(String.self, forKey: .followUpPrompt)
        traceId = container.tolerant(String.self, forKey: .traceId)
    }
}

/// Phase 6A: 当前波次的实时微调 / 急停能力声明。
public struct WaveSteeringCapabilities: Codable, Equatable, Sendable {
    public let canSoftInject: Bool
    public let canHardBrake: Bool
    public let canStopAutoBlock: Bool?
    public let preferredDeliveryAction: String?
    public let note: String?

    public init(
        canSoftInject: Bool,
        canHardBrake: Bool,
        canStopAutoBlock: Bool? = nil,
        preferredDeliveryAction: String? = nil,
        note: String? = nil
    ) {
        self.canSoftInject = canSoftInject
        self.canHardBrake = canHardBrake
        self.canStopAutoBlock = canStopAutoBlock
        self.preferredDeliveryAction = preferredDeliveryAction
        self.note = note
    }

    private enum CodingKeys: String, CodingKey {
        case canSoftInject, canHardBrake, canStopAutoBlock, preferredDeliveryAction, note
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        canSoftInject = container.tolerant(Bool.self, forKey: .canSoftInject) ?? false
        canHardBrake = container.tolerant(Bool.self, forKey: .canHardBrake) ?? false
        canStopAutoBlock = container.tolerant(Bool.self, forKey: .canStopAutoBlock)
        preferredDeliveryAction = container.tolerant(String.self, forKey: .preferredDeliveryAction)
        note = container.tolerant(String.self, forKey: .note)
    }
}

/// 全局托管纠偏档位（对齐 TS guard-config steeringAutonomyMode）。
public enum SteeringAutonomyMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case observe
    case assist
    case autopilot

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .observe: return "温和观察"
        case .assist: return "辅助直发"
        case .autopilot: return "自动护航"
        }
    }

    public var subtitle: String {
        switch self {
        case .observe: return "仅记录与提示，不主动拦停或退回"
        case .assist: return "默认：保留温和提醒，可在卡片上直发纠偏或急停"
        case .autopilot: return "收尾前对漏验证、红线违约与删断言自动退回补做（单波次最多 2 次）"
        }
    }
}

/// Phase 5: 执行面标识（交互式会话 vs 无窗编排托管会话）。
public enum ExecutionSurface: String, Codable, Sendable, Equatable {
    case interactive
    case headlessOrchestrated = "headless_orchestrated"
}

/// Phase 5: 无窗实时纠偏指令模式。
public enum HeadlessSteeringMode: String, Codable, Sendable, Equatable {
    case softInject = "soft_inject"
    case hardBrake = "hard_brake"
}

/// Phase 5: 随 WorkWave 下发的排队中无窗纠偏摘要。
public struct PendingHeadlessSteeringSummary: Codable, Sendable, Equatable {
    public let id: String
    public let mode: HeadlessSteeringMode
    public let message: String
    public let createdAt: Double
    public let sessionId: String?

    public init(
        id: String,
        mode: HeadlessSteeringMode,
        message: String,
        createdAt: Double = 0,
        sessionId: String? = nil
    ) {
        self.id = id
        self.mode = mode
        self.message = message
        self.createdAt = createdAt
        self.sessionId = sessionId
    }

    private enum CodingKeys: String, CodingKey {
        case id, mode, message, createdAt, sessionId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? ""
        mode = container.tolerant(HeadlessSteeringMode.self, forKey: .mode) ?? .softInject
        message = container.tolerant(String.self, forKey: .message) ?? ""
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
        sessionId = container.tolerant(String.self, forKey: .sessionId)
    }
}

/// Phase 5: Daemon 回执的无窗纠偏排队 / 撤回 / 平台评论结果。
public struct HeadlessControlActionResult: Codable, Sendable, Equatable {
    public let requestId: String
    public let action: String // "steer_enqueue" | "steer_clear" | "post_comment" | "force_settle"
    public let cwd: String
    public let ok: Bool
    public let summary: String
    public let error: String?
    public let ts: Double

    public init(
        requestId: String,
        action: String,
        cwd: String,
        ok: Bool,
        summary: String,
        error: String? = nil,
        ts: Double = 0
    ) {
        self.requestId = requestId
        self.action = action
        self.cwd = cwd
        self.ok = ok
        self.summary = summary
        self.error = error
        self.ts = ts
    }

    private enum CodingKeys: String, CodingKey {
        case requestId, action, cwd, ok, summary, error, ts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
        action = container.tolerant(String.self, forKey: .action) ?? ""
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        error = container.tolerant(String.self, forKey: .error)
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
    }
}

/// Phase 3 (P5): 波次快照与一键回退状态。
public enum WaveCheckpointStatus: String, Codable, Sendable, Equatable {
    case ready
    case rolledBack = "rolled_back"
    case undone
    case unavailable
}

/// Phase 3 (P5): 随 WorkWave 下发的波次快照摘要。
public struct WaveCheckpointInfo: Codable, Sendable, Equatable {
    public let checkpointId: String
    public let waveId: String
    public let status: WaveCheckpointStatus
    public let capturedAt: Double
    public let rollbackFileCount: Int
    public let rollbackFiles: [String]
    public let canUndoRollback: Bool
    public let lastActionAt: Double?
    public let lastActionSummary: String?
    public let baselineQuality: String?
    public let anchorCount: Int?
    public let latestAnchorKind: FlightAnchorKind?
    public let latestAnchorLabel: String?

    public var isPostMutationBaseline: Bool {
        baselineQuality == "post_mutation"
    }

    private enum CodingKeys: String, CodingKey {
        case checkpointId, waveId, status, capturedAt
        case rollbackFileCount, rollbackFiles, canUndoRollback
        case lastActionAt, lastActionSummary, baselineQuality
        case anchorCount, latestAnchorKind, latestAnchorLabel
    }

    public init(
        checkpointId: String,
        waveId: String,
        status: WaveCheckpointStatus = .ready,
        capturedAt: Double = 0,
        rollbackFileCount: Int = 0,
        rollbackFiles: [String] = [],
        canUndoRollback: Bool = false,
        lastActionAt: Double? = nil,
        lastActionSummary: String? = nil,
        baselineQuality: String? = nil,
        anchorCount: Int? = nil,
        latestAnchorKind: FlightAnchorKind? = nil,
        latestAnchorLabel: String? = nil
    ) {
        self.checkpointId = checkpointId
        self.waveId = waveId
        self.status = status
        self.capturedAt = capturedAt
        self.rollbackFileCount = rollbackFileCount
        self.rollbackFiles = rollbackFiles
        self.canUndoRollback = canUndoRollback
        self.lastActionAt = lastActionAt
        self.lastActionSummary = lastActionSummary
        self.baselineQuality = baselineQuality
        self.anchorCount = anchorCount
        self.latestAnchorKind = latestAnchorKind
        self.latestAnchorLabel = latestAnchorLabel
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        checkpointId = container.tolerant(String.self, forKey: .checkpointId) ?? ""
        waveId = container.tolerant(String.self, forKey: .waveId) ?? ""
        status = container.tolerant(WaveCheckpointStatus.self, forKey: .status) ?? .unavailable
        capturedAt = container.tolerant(Double.self, forKey: .capturedAt) ?? 0
        rollbackFileCount = container.tolerant(Int.self, forKey: .rollbackFileCount) ?? 0
        rollbackFiles = container.tolerant([String].self, forKey: .rollbackFiles) ?? []
        canUndoRollback = container.tolerant(Bool.self, forKey: .canUndoRollback) ?? false
        lastActionAt = container.tolerant(Double.self, forKey: .lastActionAt)
        lastActionSummary = container.tolerant(String.self, forKey: .lastActionSummary)
        baselineQuality = container.tolerant(String.self, forKey: .baselineQuality)
        anchorCount = container.tolerant(Int.self, forKey: .anchorCount)
        latestAnchorKind = container.tolerant(FlightAnchorKind.self, forKey: .latestAnchorKind)
        latestAnchorLabel = container.tolerant(String.self, forKey: .latestAnchorLabel)
    }
}

/// Phase 3 (P5): Daemon 回执的波次回退 / 撤销回退结果。
public struct WaveCheckpointActionResult: Codable, Sendable, Equatable {
    public let requestId: String
    public let action: String // "rollback" | "undo"
    public let cwd: String
    public let waveId: String
    public let ok: Bool
    public let summary: String
    public let restoredCount: Int?
    public let removedCount: Int?
    public let error: String?
    public let ts: Double

    private enum CodingKeys: String, CodingKey {
        case requestId, action, cwd, waveId, ok, summary
        case restoredCount, removedCount, error, ts
    }

    public init(
        requestId: String,
        action: String,
        cwd: String,
        waveId: String,
        ok: Bool,
        summary: String,
        restoredCount: Int? = nil,
        removedCount: Int? = nil,
        error: String? = nil,
        ts: Double = 0
    ) {
        self.requestId = requestId
        self.action = action
        self.cwd = cwd
        self.waveId = waveId
        self.ok = ok
        self.summary = summary
        self.restoredCount = restoredCount
        self.removedCount = removedCount
        self.error = error
        self.ts = ts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
        action = container.tolerant(String.self, forKey: .action) ?? "rollback"
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        waveId = container.tolerant(String.self, forKey: .waveId) ?? ""
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        restoredCount = container.tolerant(Int.self, forKey: .restoredCount)
        removedCount = container.tolerant(Int.self, forKey: .removedCount)
        error = container.tolerant(String.self, forKey: .error)
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
    }
}

/// v1.3 工作区只读 Git 工作区实况摘要。
public struct WorkspaceGitSummary: Codable, Equatable, Sendable {
    public let branch: String?
    public let dirtyFileCount: Int
    public let untrackedCount: Int
    public let totalAddedLines: Int
    public let totalRemovedLines: Int
    public let capturedAt: Double

    public init(
        branch: String? = nil,
        dirtyFileCount: Int = 0,
        untrackedCount: Int = 0,
        totalAddedLines: Int = 0,
        totalRemovedLines: Int = 0,
        capturedAt: Double = 0
    ) {
        self.branch = branch
        self.dirtyFileCount = dirtyFileCount
        self.untrackedCount = untrackedCount
        self.totalAddedLines = totalAddedLines
        self.totalRemovedLines = totalRemovedLines
        self.capturedAt = capturedAt
    }

    private enum CodingKeys: String, CodingKey {
        case branch, dirtyFileCount, untrackedCount, totalAddedLines, totalRemovedLines, capturedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        branch = container.tolerant(String.self, forKey: .branch)
        dirtyFileCount = container.tolerant(Int.self, forKey: .dirtyFileCount) ?? 0
        untrackedCount = container.tolerant(Int.self, forKey: .untrackedCount) ?? 0
        totalAddedLines = container.tolerant(Int.self, forKey: .totalAddedLines) ?? 0
        totalRemovedLines = container.tolerant(Int.self, forKey: .totalRemovedLines) ?? 0
        capturedAt = container.tolerant(Double.self, forKey: .capturedAt) ?? 0
    }
}

/// Phase 6B: Git Worktree 隔离工作区元数据。
public struct WorktreeMeta: Codable, Equatable, Sendable {
    public let isWorktree: Bool
    public let mainRepoRoot: String
    public let branch: String?
    public let mainBranch: String?
    public let isVigilManaged: Bool?
    public let siblingWorkspaceIds: [String]

    public init(
        isWorktree: Bool = false,
        mainRepoRoot: String = "",
        branch: String? = nil,
        mainBranch: String? = nil,
        isVigilManaged: Bool? = nil,
        siblingWorkspaceIds: [String] = []
    ) {
        self.isWorktree = isWorktree
        self.mainRepoRoot = mainRepoRoot
        self.branch = branch
        self.mainBranch = mainBranch
        self.isVigilManaged = isVigilManaged
        self.siblingWorkspaceIds = siblingWorkspaceIds
    }

    private enum CodingKeys: String, CodingKey {
        case isWorktree, mainRepoRoot, branch, mainBranch, isVigilManaged, siblingWorkspaceIds
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        isWorktree = container.tolerant(Bool.self, forKey: .isWorktree) ?? false
        mainRepoRoot = container.tolerant(String.self, forKey: .mainRepoRoot) ?? ""
        branch = container.tolerant(String.self, forKey: .branch)
        mainBranch = container.tolerant(String.self, forKey: .mainBranch)
        isVigilManaged = container.tolerant(Bool.self, forKey: .isVigilManaged)
        siblingWorkspaceIds = container.tolerant([String].self, forKey: .siblingWorkspaceIds) ?? []
    }
}

/// Phase 6B: 同仓兄弟 Worktree 触及相同文件的轻量重叠提示。
public struct SiblingWorktreeOverlap: Codable, Equatable, Sendable, Identifiable {
    public let filePath: String
    public let fileName: String
    public let siblingWorkspaceId: String
    public let siblingWorkspaceName: String
    public let siblingBranch: String?
    public var id: String { "\(siblingWorkspaceId)::\(filePath)" }

    public init(
        filePath: String,
        fileName: String,
        siblingWorkspaceId: String,
        siblingWorkspaceName: String,
        siblingBranch: String? = nil
    ) {
        self.filePath = filePath
        self.fileName = fileName
        self.siblingWorkspaceId = siblingWorkspaceId
        self.siblingWorkspaceName = siblingWorkspaceName
        self.siblingBranch = siblingBranch
    }

    private enum CodingKeys: String, CodingKey {
        case filePath, fileName, siblingWorkspaceId, siblingWorkspaceName, siblingBranch
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedPath = container.tolerant(String.self, forKey: .filePath) ?? ""
        filePath = decodedPath
        let decodedName = container.tolerant(String.self, forKey: .fileName) ?? ""
        fileName = decodedName.isEmpty ? (decodedPath as NSString).lastPathComponent : decodedName
        siblingWorkspaceId = container.tolerant(String.self, forKey: .siblingWorkspaceId) ?? ""
        siblingWorkspaceName = container.tolerant(String.self, forKey: .siblingWorkspaceName) ?? ""
        siblingBranch = container.tolerant(String.self, forKey: .siblingBranch)
    }
}

/// M10.2: 跨 Worktree / 跨 Agent 导出接口契约破坏性变更冲突明细（0-Token AST 静态分析）。
public struct ContractConflictDetail: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let producerFilePath: String
    public let producerFileName: String
    public let symbolName: String
    /// "symbol_removed" | "required_param_added" | "param_count_changed" | "member_removed" | "member_made_required"
    public let kind: String
    public let signatureDelta: String
    public let consumerFilePath: String
    public let consumerFileName: String
    public let consumerLine: Int?
    public let siblingWorkspaceId: String?
    public let siblingWorkspaceName: String?
    public let siblingBranch: String?
    public let producerAgentLabel: String?
    public let consumerAgentLabel: String?
    public let syncPrompt: String

    public init(
        id: String = UUID().uuidString,
        producerFilePath: String,
        producerFileName: String = "",
        symbolName: String,
        kind: String,
        signatureDelta: String,
        consumerFilePath: String,
        consumerFileName: String = "",
        consumerLine: Int? = nil,
        siblingWorkspaceId: String? = nil,
        siblingWorkspaceName: String? = nil,
        siblingBranch: String? = nil,
        producerAgentLabel: String? = nil,
        consumerAgentLabel: String? = nil,
        syncPrompt: String = ""
    ) {
        self.id = id
        self.producerFilePath = producerFilePath
        self.producerFileName = producerFileName.isEmpty
            ? (producerFilePath as NSString).lastPathComponent
            : producerFileName
        self.symbolName = symbolName
        self.kind = kind
        self.signatureDelta = signatureDelta
        self.consumerFilePath = consumerFilePath
        self.consumerFileName = consumerFileName.isEmpty
            ? (consumerFilePath as NSString).lastPathComponent
            : consumerFileName
        self.consumerLine = consumerLine
        self.siblingWorkspaceId = siblingWorkspaceId
        self.siblingWorkspaceName = siblingWorkspaceName
        self.siblingBranch = siblingBranch
        self.producerAgentLabel = producerAgentLabel
        self.consumerAgentLabel = consumerAgentLabel
        self.syncPrompt = syncPrompt
    }

    private enum CodingKeys: String, CodingKey {
        case id, producerFilePath, producerFileName, symbolName, kind, signatureDelta
        case consumerFilePath, consumerFileName, consumerLine
        case siblingWorkspaceId, siblingWorkspaceName, siblingBranch
        case producerAgentLabel, consumerAgentLabel, syncPrompt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedProducerPath = container.tolerant(String.self, forKey: .producerFilePath) ?? ""
        producerFilePath = decodedProducerPath
        let decodedProducerName = container.tolerant(String.self, forKey: .producerFileName) ?? ""
        producerFileName = decodedProducerName.isEmpty
            ? (decodedProducerPath as NSString).lastPathComponent
            : decodedProducerName
        symbolName = container.tolerant(String.self, forKey: .symbolName) ?? ""
        kind = container.tolerant(String.self, forKey: .kind) ?? ""
        signatureDelta = container.tolerant(String.self, forKey: .signatureDelta) ?? ""
        let decodedConsumerPath = container.tolerant(String.self, forKey: .consumerFilePath) ?? ""
        consumerFilePath = decodedConsumerPath
        let decodedConsumerName = container.tolerant(String.self, forKey: .consumerFileName) ?? ""
        consumerFileName = decodedConsumerName.isEmpty
            ? (decodedConsumerPath as NSString).lastPathComponent
            : decodedConsumerName
        consumerLine = container.tolerant(Int.self, forKey: .consumerLine)
        siblingWorkspaceId = container.tolerant(String.self, forKey: .siblingWorkspaceId)
        siblingWorkspaceName = container.tolerant(String.self, forKey: .siblingWorkspaceName)
        siblingBranch = container.tolerant(String.self, forKey: .siblingBranch)
        producerAgentLabel = container.tolerant(String.self, forKey: .producerAgentLabel)
        consumerAgentLabel = container.tolerant(String.self, forKey: .consumerAgentLabel)
        syncPrompt = container.tolerant(String.self, forKey: .syncPrompt) ?? ""
        let decodedId = container.tolerant(String.self, forKey: .id) ?? ""
        id = decodedId.isEmpty
            ? "\(decodedProducerPath)::\(symbolName)::\(decodedConsumerPath)::\(consumerLine ?? 0)"
            : decodedId
    }
}

/// Phase 6B: Worktree 相对基线的差异摘要。
public struct WorktreeDiffSummary: Codable, Equatable, Sendable {
    public let worktreePath: String
    public let branch: String?
    public let baseRef: String
    public let aheadCommitCount: Int
    public let dirtyFileCount: Int
    public let changedFiles: [String]
    public let addedLines: Int
    public let removedLines: Int

    public init(
        worktreePath: String,
        branch: String? = nil,
        baseRef: String = "",
        aheadCommitCount: Int = 0,
        dirtyFileCount: Int = 0,
        changedFiles: [String] = [],
        addedLines: Int = 0,
        removedLines: Int = 0
    ) {
        self.worktreePath = worktreePath
        self.branch = branch
        self.baseRef = baseRef
        self.aheadCommitCount = aheadCommitCount
        self.dirtyFileCount = dirtyFileCount
        self.changedFiles = changedFiles
        self.addedLines = addedLines
        self.removedLines = removedLines
    }

    private enum CodingKeys: String, CodingKey {
        case worktreePath, branch, baseRef, aheadCommitCount, dirtyFileCount
        case changedFiles, addedLines, removedLines
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        worktreePath = container.tolerant(String.self, forKey: .worktreePath) ?? ""
        branch = container.tolerant(String.self, forKey: .branch)
        baseRef = container.tolerant(String.self, forKey: .baseRef) ?? ""
        aheadCommitCount = container.tolerant(Int.self, forKey: .aheadCommitCount) ?? 0
        dirtyFileCount = container.tolerant(Int.self, forKey: .dirtyFileCount) ?? 0
        changedFiles = container.tolerant([String].self, forKey: .changedFiles) ?? []
        addedLines = container.tolerant(Int.self, forKey: .addedLines) ?? 0
        removedLines = container.tolerant(Int.self, forKey: .removedLines) ?? 0
    }
}

/// Phase 6B: Daemon 回执的 Worktree 创建 / 检查 / 合回 / 清理结果。
public struct WorktreeActionResult: Codable, Equatable, Sendable {
    public let action: String // "create" | "inspect" | "merge_back" | "remove"
    public let ok: Bool
    public let summary: String
    public let worktreePath: String?
    public let mainRepoRoot: String?
    public let branch: String?
    public let checkpointRef: String?
    public let conflictFiles: [String]?
    public let diffSummary: WorktreeDiffSummary?
    public let error: String?

    public init(
        action: String,
        ok: Bool,
        summary: String,
        worktreePath: String? = nil,
        mainRepoRoot: String? = nil,
        branch: String? = nil,
        checkpointRef: String? = nil,
        conflictFiles: [String]? = nil,
        diffSummary: WorktreeDiffSummary? = nil,
        error: String? = nil
    ) {
        self.action = action
        self.ok = ok
        self.summary = summary
        self.worktreePath = worktreePath
        self.mainRepoRoot = mainRepoRoot
        self.branch = branch
        self.checkpointRef = checkpointRef
        self.conflictFiles = conflictFiles
        self.diffSummary = diffSummary
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case action, ok, summary, worktreePath, mainRepoRoot, branch
        case checkpointRef, conflictFiles, diffSummary, error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        action = container.tolerant(String.self, forKey: .action) ?? ""
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        worktreePath = container.tolerant(String.self, forKey: .worktreePath)
        mainRepoRoot = container.tolerant(String.self, forKey: .mainRepoRoot)
        branch = container.tolerant(String.self, forKey: .branch)
        checkpointRef = container.tolerant(String.self, forKey: .checkpointRef)
        conflictFiles = container.tolerant([String].self, forKey: .conflictFiles)
        diffSummary = container.tolerant(WorktreeDiffSummary.self, forKey: .diffSummary)
        error = container.tolerant(String.self, forKey: .error)
    }
}

/// 一个项目目录的工作区视角摘要（顶部 Tab 的数据源）。
public struct WorkspaceSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let projectName: String
    public let cwd: String
    public let agentTypes: [String]
    public let primarySessionId: String
    public let isBusy: Bool
    public let activeWorkerCount: Int
    public let totalSessionCount: Int
    public let health: HealthLevel
    public let lastActivityAt: Double
    public let headline: String
    public let waves: [WorkWave]
    public let steeringGuidance: SteeringGuidance?
    /// 工作区级主动告警横幅（最高优先级的在跑波次告警）。旧版 daemon 不发 → nil。
    public let activeAlertBanner: String?
    /// v1.2：工作区级并发文件撞车明细（含跨波次冲突）。旧版 daemon 不发 → nil。
    public let fileConflicts: [FileConflictDetail]?
    /// v1.2：工作区级一键冲突协调指令。旧版 daemon 不发 → nil。
    public let activeConflictPrompt: String?
    /// v1.3：工作区只读 Git 实况摘要。旧版 daemon 不发 → nil。
    public let gitSummary: WorkspaceGitSummary?
    /// 外部无头任务需求上下文。旧版 daemon 不发 → nil。
    public let externalTaskRequirement: ExternalTaskContext?
    /// Phase 6B: Worktree 隔离元数据。旧版 daemon 不发 → nil。
    public let worktreeMeta: WorktreeMeta?
    /// Phase 6B: 同仓兄弟 Worktree 触及相同文件的柔和提示列表。旧版 daemon 不发 → nil。
    public let siblingWorktreeOverlaps: [SiblingWorktreeOverlap]?
    /// 外部任务归属视角。旧版 daemon 不发 → nil。
    public let ownership: ExternalTaskOwnership?
    /// 外部任务归属人展示名。旧版 daemon 不发 → nil。
    public let ownerName: String?
    /// M10.2: 跨 Worktree / 跨 Agent 导出接口契约破坏性变更冲突列表。旧版 daemon 不发 → nil。
    public let contractConflicts: [ContractConflictDetail]?
    /// 常驻 Pi 进程仍在运行旧版插件时由 daemon 标记为 true。旧版 daemon 不发 → nil。
    public let stalePiBeacon: Bool?

    public init(
        id: String,
        projectName: String,
        cwd: String,
        agentTypes: [String] = [],
        primarySessionId: String = "",
        isBusy: Bool = false,
        activeWorkerCount: Int = 0,
        totalSessionCount: Int = 0,
        health: HealthLevel = .healthy,
        lastActivityAt: Double = 0,
        headline: String = "",
        waves: [WorkWave] = [],
        steeringGuidance: SteeringGuidance? = nil,
        activeAlertBanner: String? = nil,
        fileConflicts: [FileConflictDetail]? = nil,
        activeConflictPrompt: String? = nil,
        gitSummary: WorkspaceGitSummary? = nil,
        externalTaskRequirement: ExternalTaskContext? = nil,
        worktreeMeta: WorktreeMeta? = nil,
        siblingWorktreeOverlaps: [SiblingWorktreeOverlap]? = nil,
        ownership: ExternalTaskOwnership? = nil,
        ownerName: String? = nil,
        contractConflicts: [ContractConflictDetail]? = nil,
        stalePiBeacon: Bool? = nil
    ) {
        self.id = id
        self.projectName = projectName
        self.cwd = cwd
        self.agentTypes = agentTypes
        self.primarySessionId = primarySessionId
        self.isBusy = isBusy
        self.activeWorkerCount = activeWorkerCount
        self.totalSessionCount = totalSessionCount
        self.health = health
        self.lastActivityAt = lastActivityAt
        self.headline = headline
        self.waves = waves
        self.steeringGuidance = steeringGuidance
        self.activeAlertBanner = activeAlertBanner
        self.fileConflicts = fileConflicts
        self.activeConflictPrompt = activeConflictPrompt
        self.gitSummary = gitSummary
        self.externalTaskRequirement = externalTaskRequirement
        self.worktreeMeta = worktreeMeta
        self.siblingWorktreeOverlaps = siblingWorktreeOverlaps
        self.ownership = ownership
        self.ownerName = ownerName
        self.contractConflicts = contractConflicts
        self.stalePiBeacon = stalePiBeacon
    }

    private enum CodingKeys: String, CodingKey {
        case id, projectName, cwd, agentTypes, primarySessionId, isBusy, activeWorkerCount
        case totalSessionCount, health, lastActivityAt, headline, waves, steeringGuidance
        case activeAlertBanner, fileConflicts, activeConflictPrompt, gitSummary
        case externalTaskRequirement, worktreeMeta, siblingWorktreeOverlaps
        case ownership, ownerName, contractConflicts, stalePiBeacon
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case multicaRequirement
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let legacyContainer = try? decoder.container(keyedBy: LegacyCodingKeys.self)
        let decodedCwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        id = container.tolerant(String.self, forKey: .id) ?? decodedCwd
        cwd = decodedCwd
        projectName = container.tolerant(String.self, forKey: .projectName)
            ?? Self.fallbackProjectName(decodedCwd)
        agentTypes = container.tolerant([String].self, forKey: .agentTypes) ?? []
        primarySessionId = container.tolerant(String.self, forKey: .primarySessionId) ?? ""
        isBusy = container.tolerant(Bool.self, forKey: .isBusy) ?? false
        activeWorkerCount = container.tolerant(Int.self, forKey: .activeWorkerCount) ?? 0
        totalSessionCount = container.tolerant(Int.self, forKey: .totalSessionCount) ?? 0
        health = container.tolerant(HealthLevel.self, forKey: .health) ?? .healthy
        lastActivityAt = container.tolerant(Double.self, forKey: .lastActivityAt) ?? 0
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        waves = container.tolerant([WorkWave].self, forKey: .waves) ?? []
        steeringGuidance = container.tolerant(SteeringGuidance.self, forKey: .steeringGuidance)
        activeAlertBanner = container.tolerant(String.self, forKey: .activeAlertBanner)
        fileConflicts = container.tolerant([FileConflictDetail].self, forKey: .fileConflicts)
        activeConflictPrompt = container.tolerant(String.self, forKey: .activeConflictPrompt)
        gitSummary = container.tolerant(WorkspaceGitSummary.self, forKey: .gitSummary)
        externalTaskRequirement = container.tolerant(ExternalTaskContext.self, forKey: .externalTaskRequirement)
            ?? legacyContainer?.tolerant(ExternalTaskContext.self, forKey: .multicaRequirement)
        worktreeMeta = container.tolerant(WorktreeMeta.self, forKey: .worktreeMeta)
        siblingWorktreeOverlaps = container.lossyOptionalArray(SiblingWorktreeOverlap.self, forKey: .siblingWorktreeOverlaps)
        ownership = container.tolerant(ExternalTaskOwnership.self, forKey: .ownership)
        ownerName = container.tolerant(String.self, forKey: .ownerName)
        if let decodedConflicts = container.lossyOptionalArray(ContractConflictDetail.self, forKey: .contractConflicts),
           !decodedConflicts.isEmpty {
            contractConflicts = decodedConflicts
        } else {
            contractConflicts = nil
        }
        stalePiBeacon = container.tolerant(Bool.self, forKey: .stalePiBeacon)
    }

    public var hasStalePiBeacon: Bool { stalePiBeacon == true }

    public static func isExternalTaskWorkspaceId(_ id: String) -> Bool {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.hasPrefix("/"),
              !trimmed.hasPrefix("~"),
              let colonIdx = trimmed.firstIndex(of: ":") else {
            return false
        }
        let prefix = String(trimmed[..<colonIdx])
        let rest = String(trimmed[trimmed.index(after: colonIdx)...])
        guard !rest.isEmpty else { return false }
        let reserved: Set<String> = ["session", "local", "file", "http", "https"]
        guard !reserved.contains(prefix) else { return false }
        guard (2...24).contains(prefix.count),
              let first = prefix.first,
              first.isASCII && first.isLowercase && first.isLetter else {
            return false
        }
        return prefix.allSatisfy { ch in
            ch.isASCII && ((ch.isLowercase && ch.isLetter) || ch.isNumber || ch == "-" || ch == "_")
        }
    }

    public var externalTaskProvider: String? {
        if let explicit = externalTaskRequirement?.resolvedProvider {
            return explicit
        }
        guard Self.isExternalTaskWorkspaceId(id),
              let colonIdx = id.firstIndex(of: ":") else {
            return nil
        }
        let prefix = String(id[..<colonIdx])
        return prefix == "task" ? nil : prefix
    }

    public var isExternalTaskWorkspace: Bool {
        externalTaskRequirement != nil || Self.isExternalTaskWorkspaceId(id)
    }

    private static func fallbackProjectName(_ cwd: String) -> String {
        let tail = cwd.split(separator: "/").last.map(String.init) ?? ""
        return tail.isEmpty ? "未命名项目" : tail
    }

    /// 真实在跑的 worker 数：优先用 daemon 的 activeWorkerCount，缺失时回落到波次统计。
    public var liveWorkerCount: Int {
        if activeWorkerCount > 0 { return activeWorkerCount }
        return waves.reduce(0) { $0 + $1.runningWorkerCount }
    }

    public var runningWaveCount: Int {
        waves.reduce(into: 0) { count, wave in
            if wave.isRunning { count += 1 }
        }
    }

    /// 工作区焦点卡片是否存在可见红色告警（Tab / 刘海药丸共用的单一真值）。
    public var hasVisibleRedAlert: Bool {
        let isWorkspaceRunning = isBusy && waves.contains(where: \.isRunning)
        if isWorkspaceRunning {
            let hasConflicts = !(fileConflicts ?? []).isEmpty
            return waves.filter(\.isRunning).contains {
                $0.hasVisibleRedAlert(workspaceHasConflicts: hasConflicts)
            }
        }
        return waves.first?.hasVisibleRedAlert() == true
    }

    /// 工作区焦点卡片是否存在可见琥珀色提示或待确认状态。
    public var hasVisibleAmberAlert: Bool {
        guard !hasVisibleRedAlert else { return false }
        let isWorkspaceRunning = isBusy && waves.contains(where: \.isRunning)
        if isWorkspaceRunning {
            return waves.filter(\.isRunning).contains(where: \.hasVisibleAmberAlert)
        }
        return waves.first?.hasVisibleAmberAlert == true
    }

    public var hasWaitingUser: Bool {
        if isBusy {
            return waves.filter(\.isRunning).contains(where: \.hasWaitingUser)
        }
        return waves.first?.workers.contains(where: { $0.liveState == .waitingUser }) == true
    }

    /// 顶部焦点波次是否正处于活跃停滞态（未确定性收口且处于 stalled，属于运行中长任务而非已完成项）。
    public var hasLeadingActiveStalledWave: Bool {
        guard let leading = waves.first else { return false }
        if !leading.isRunning && leading.endedAt != nil {
            return false
        }
        return leading.activeGuardrail?.code == "stalled"
            || leading.workers.contains(where: { $0.liveState == .stalled })
    }

    /// 工作区当前是否存在并发文件撞车（仅在工作区处于忙碌态时生效）。
    public var hasActiveFileConflict: Bool {
        isBusy && !(fileConflicts ?? []).isEmpty
    }
}

// ============================================================================
// v0.9 交互确认 / 单选多选问答（Interaction Bus）
// ----------------------------------------------------------------------------
// 与 src/ports/live.ts 1:1 对齐：Pi / AGY 的 hook 在需要用户点头（权限）或需要
// 用户选择（问答）时，把请求通过 daemon 送到灵动岛，用户在岛上点一下就能回执，
// 不必回到终端窗口。
//
// 全部类型保持「逐字段宽容解码」：未来 daemon 新增字段 / 新增枚举 rawValue
// 都不会把整帧快照打挂，最坏情况只是某张交互卡少显示一行字。
// ============================================================================

public enum InteractionKind: String, Codable, Sendable, Equatable {
    /// 命令执行权限确认（展示命令块 + 允许 / 拒绝）。
    case permission
    /// 单选 / 多选问答（展示选项 + 提交回答）。
    case question

    public var label: String {
        switch self {
        case .permission: return "权限确认"
        case .question: return "等待选择"
        }
    }

    /// 未知类型（未来 daemon 新增）回落成问答，绝不打挂整帧。
    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = InteractionKind(rawValue: raw) ?? .question
    }
}

public enum ApprovalOrigin: String, Codable, Sendable, Equatable {
    case vigilPolicyHook = "vigil_policy_hook"
    case hostNativePrompt = "host_native_prompt"
}

public enum ApprovalTransport: String, Codable, Sendable, Equatable {
    case protocolHook = "protocol_hook"
    case axMirror = "ax_mirror"
    case backgroundHint = "background_hint"
}

public enum InteractionPresentationMode: String, Codable, Sendable, Equatable {
    case policyGate = "policy_gate"
    case hostPermission = "host_permission"
    case singleSelect = "single_select"
    case multiSelect = "multi_select"
    case planReview = "plan_review"
    case openHostOnly = "open_host_only"
}

/// 问答请求里的一道题：题干 + 候选项 + 是否多选。
public struct InteractionQuestionItem: Codable, Sendable, Equatable {
    public let question: String
    public let options: [String]
    public let isMultiSelect: Bool

    private enum CodingKeys: String, CodingKey {
        case question, options, isMultiSelect
    }

    public init(question: String, options: [String], isMultiSelect: Bool = false) {
        self.question = question
        self.options = options
        self.isMultiSelect = isMultiSelect
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        question = container.tolerant(String.self, forKey: .question) ?? ""
        options = container.tolerant([String].self, forKey: .options) ?? []
        isMultiSelect = container.tolerant(Bool.self, forKey: .isMultiSelect) ?? false
    }
}

// MARK: - Approval Decision Brief & Audit (0-Token 审批决策简报与审计)

public enum ApprovalRiskLevel: String, Codable, Sendable, Equatable {
    case low
    case medium
    case high

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ApprovalRiskLevel(rawValue: raw) ?? .medium
    }
}

public struct ApprovalAllowPattern: Codable, Sendable, Equatable {
    public let pattern: String
    public let displayLabel: String

    private enum CodingKeys: String, CodingKey {
        case pattern, displayLabel
    }

    public init(pattern: String, displayLabel: String) {
        self.pattern = pattern
        self.displayLabel = displayLabel
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        pattern = container.tolerant(String.self, forKey: .pattern) ?? ""
        displayLabel = container.tolerant(String.self, forKey: .displayLabel) ?? ""
    }
}

public struct ApprovalDenyRuleSuggestion: Codable, Sendable, Equatable {
    public let regexPattern: String
    public let displayLabel: String
    public let reason: String

    private enum CodingKeys: String, CodingKey {
        case regexPattern, displayLabel, reason
    }

    public init(regexPattern: String, displayLabel: String, reason: String) {
        self.regexPattern = regexPattern
        self.displayLabel = displayLabel
        self.reason = reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        regexPattern = container.tolerant(String.self, forKey: .regexPattern) ?? ""
        displayLabel = container.tolerant(String.self, forKey: .displayLabel) ?? ""
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
    }
}

public struct ApprovalFileConflictHint: Codable, Equatable, Sendable, Hashable {
    public let filePath: String
    public let fileName: String
    public let conflictingAgents: [String]

    private enum CodingKeys: String, CodingKey {
        case filePath, fileName, conflictingAgents
    }

    public init(
        filePath: String,
        fileName: String,
        conflictingAgents: [String] = []
    ) {
        self.filePath = filePath
        self.fileName = fileName
        self.conflictingAgents = conflictingAgents
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedPath = container.tolerant(String.self, forKey: .filePath) ?? ""
        filePath = decodedPath
        let decodedName = container.tolerant(String.self, forKey: .fileName)
        if let decodedName, !decodedName.isEmpty {
            fileName = decodedName
        } else {
            fileName = decodedPath.split(separator: "/").last.map(String.init) ?? decodedPath
        }
        conflictingAgents = container.tolerant([String].self, forKey: .conflictingAgents) ?? []
    }
}

/// Phase 3 (P6): 审批操作的可逆性 5 级分级。
public enum ApprovalReversibility: String, Codable, Sendable, Equatable {
    case readOnly = "read_only"
    case reversibleSnapshot = "reversible_snapshot"
    case reversibleLocal = "reversible_local"
    case localStateChange = "local_state_change"
    case irreversibleExternal = "irreversible_external"
}

public struct ApprovalDecisionBrief: Codable, Sendable, Equatable {
    public let riskLevel: ApprovalRiskLevel
    public let headline: String
    public let factors: [String]
    public let targets: [String]
    public let riskHighlights: [String]
    public let allowPattern: ApprovalAllowPattern?
    public let denyRuleSuggestion: ApprovalDenyRuleSuggestion?
    public let activeConflicts: [ApprovalFileConflictHint]?
    public let reversibility: ApprovalReversibility?
    public let reversibilityReason: String?

    private enum CodingKeys: String, CodingKey {
        case riskLevel, headline, factors, targets, riskHighlights, allowPattern, denyRuleSuggestion
        case activeConflicts, reversibility, reversibilityReason
    }

    public init(
        riskLevel: ApprovalRiskLevel = .medium,
        headline: String,
        factors: [String] = [],
        targets: [String] = [],
        riskHighlights: [String] = [],
        allowPattern: ApprovalAllowPattern? = nil,
        denyRuleSuggestion: ApprovalDenyRuleSuggestion? = nil,
        activeConflicts: [ApprovalFileConflictHint]? = nil,
        reversibility: ApprovalReversibility? = nil,
        reversibilityReason: String? = nil
    ) {
        self.riskLevel = riskLevel
        self.headline = headline
        self.factors = factors
        self.targets = targets
        self.riskHighlights = riskHighlights
        self.allowPattern = allowPattern
        self.denyRuleSuggestion = denyRuleSuggestion
        self.activeConflicts = activeConflicts
        self.reversibility = reversibility
        self.reversibilityReason = reversibilityReason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        riskLevel = container.tolerant(ApprovalRiskLevel.self, forKey: .riskLevel) ?? .medium
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        factors = container.tolerant([String].self, forKey: .factors) ?? []
        targets = container.tolerant([String].self, forKey: .targets) ?? []
        riskHighlights = container.tolerant([String].self, forKey: .riskHighlights) ?? []
        allowPattern = container.tolerant(ApprovalAllowPattern.self, forKey: .allowPattern)
        denyRuleSuggestion = container.tolerant(ApprovalDenyRuleSuggestion.self, forKey: .denyRuleSuggestion)
        activeConflicts = container.tolerant([ApprovalFileConflictHint].self, forKey: .activeConflicts)
        reversibility = container.tolerant(ApprovalReversibility.self, forKey: .reversibility)
        reversibilityReason = container.tolerant(String.self, forKey: .reversibilityReason)
    }

    public func upgradedForActiveWaveCheckpoint(_ hasCheckpoint: Bool) -> ApprovalDecisionBrief {
        guard hasCheckpoint, reversibility == .reversibleLocal else {
            return self
        }
        return ApprovalDecisionBrief(
            riskLevel: riskLevel,
            headline: headline,
            factors: factors,
            targets: targets,
            riskHighlights: riskHighlights,
            allowPattern: allowPattern,
            denyRuleSuggestion: denyRuleSuggestion,
            activeConflicts: activeConflicts,
            reversibility: .reversibleSnapshot,
            reversibilityReason: "已建本轮快照，可一键回退"
        )
    }
}

public enum ApprovalAuditOutcome: String, Codable, Sendable, Equatable {
    case allow
    case alwaysAllow = "always_allow"
    case autoAllow = "auto_allow"
    case deny
    case denyAndRule = "deny_and_rule"
    case policyBlock = "policy_block"
    case policyConfirm = "policy_confirm"
    case fallbackNative = "fallback_native"
    case timeout

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ApprovalAuditOutcome(rawValue: raw) ?? .fallbackNative
    }

    public var label: String {
        switch self {
        case .allow: return "允许"
        case .alwaysAllow: return "始终允许"
        case .autoAllow: return "自动放行"
        case .deny: return "拒绝"
        case .denyAndRule: return "拒绝并建规"
        case .policyBlock: return "规则拦截"
        case .policyConfirm: return "高危确认"
        case .fallbackNative: return "回原窗口"
        case .timeout: return "超时"
        }
    }
}

public struct ApprovalAuditRecord: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let ts: Double
    public let agentType: String
    public let projectName: String
    public let cwd: String
    public let toolName: String
    public let command: String?
    public let headline: String
    public let riskLevel: ApprovalRiskLevel
    public let outcome: ApprovalAuditOutcome
    public let matchedPattern: String?
    public let ruleId: String?
    public let reason: String?
    public let requestId: String?
    public let sessionId: String?
    public let policyRuleLabel: String?
    public let policyRuleSource: String?
    public let diffFileCount: Int?
    public let hasPrePushWarning: Bool?

    private enum CodingKeys: String, CodingKey {
        case id, ts, agentType, projectName, cwd, toolName, command
        case headline, riskLevel, outcome, matchedPattern, ruleId, reason
        case requestId, sessionId, policyRuleLabel, policyRuleSource
        case diffFileCount, hasPrePushWarning
    }

    public init(
        id: String,
        ts: Double,
        agentType: String,
        projectName: String,
        cwd: String,
        toolName: String,
        command: String? = nil,
        headline: String,
        riskLevel: ApprovalRiskLevel = .medium,
        outcome: ApprovalAuditOutcome,
        matchedPattern: String? = nil,
        ruleId: String? = nil,
        reason: String? = nil,
        requestId: String? = nil,
        sessionId: String? = nil,
        policyRuleLabel: String? = nil,
        policyRuleSource: String? = nil,
        diffFileCount: Int? = nil,
        hasPrePushWarning: Bool? = nil
    ) {
        self.id = id
        self.ts = ts
        self.agentType = agentType
        self.projectName = projectName
        self.cwd = cwd
        self.toolName = toolName
        self.command = command
        self.headline = headline
        self.riskLevel = riskLevel
        self.outcome = outcome
        self.matchedPattern = matchedPattern
        self.ruleId = ruleId
        self.reason = reason
        self.requestId = requestId
        self.sessionId = sessionId
        self.policyRuleLabel = policyRuleLabel
        self.policyRuleSource = policyRuleSource
        self.diffFileCount = diffFileCount
        self.hasPrePushWarning = hasPrePushWarning
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
        agentType = container.tolerant(String.self, forKey: .agentType) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        toolName = container.tolerant(String.self, forKey: .toolName) ?? ""
        command = container.tolerant(String.self, forKey: .command)
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        riskLevel = container.tolerant(ApprovalRiskLevel.self, forKey: .riskLevel) ?? .medium
        outcome = container.tolerant(ApprovalAuditOutcome.self, forKey: .outcome) ?? .fallbackNative
        matchedPattern = container.tolerant(String.self, forKey: .matchedPattern)
        ruleId = container.tolerant(String.self, forKey: .ruleId)
        reason = container.tolerant(String.self, forKey: .reason)
        requestId = container.tolerant(String.self, forKey: .requestId)
        sessionId = container.tolerant(String.self, forKey: .sessionId)
        policyRuleLabel = container.tolerant(String.self, forKey: .policyRuleLabel)
        policyRuleSource = container.tolerant(String.self, forKey: .policyRuleSource)
        diffFileCount = container.tolerant(Int.self, forKey: .diffFileCount)
        hasPrePushWarning = container.tolerant(Bool.self, forKey: .hasPrePushWarning)
    }
}

public struct SessionAlwaysAllowRuleSummary: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(sessionId)::\(ruleKey)" }

    public let ruleKey: String
    public let sessionId: String
    public let agentType: String
    public let projectName: String
    public let toolName: String
    public let pattern: String
    public let displayLabel: String
    public let hitCount: Int
    public let createdAt: Double

    private enum CodingKeys: String, CodingKey {
        case ruleKey, sessionId, agentType, projectName, toolName, pattern, displayLabel, hitCount, createdAt
    }

    public init(
        ruleKey: String,
        sessionId: String,
        agentType: String,
        projectName: String,
        toolName: String,
        pattern: String,
        displayLabel: String,
        hitCount: Int = 0,
        createdAt: Double = 0
    ) {
        self.ruleKey = ruleKey
        self.sessionId = sessionId
        self.agentType = agentType
        self.projectName = projectName
        self.toolName = toolName
        self.pattern = pattern
        self.displayLabel = displayLabel
        self.hitCount = hitCount
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ruleKey = container.tolerant(String.self, forKey: .ruleKey) ?? ""
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agentType = container.tolerant(String.self, forKey: .agentType) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        toolName = container.tolerant(String.self, forKey: .toolName) ?? ""
        pattern = container.tolerant(String.self, forKey: .pattern) ?? ""
        displayLabel = container.tolerant(String.self, forKey: .displayLabel) ?? ""
        hitCount = container.tolerant(Int.self, forKey: .hitCount) ?? 0
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
    }
}

public enum PolicyRuleScope: String, Codable, Sendable, Equatable, CaseIterable {
    case global
    case privateProject = "private_project"
    case repo

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = PolicyRuleScope(rawValue: raw) ?? .global
    }
}

public struct PersistedCommandGuardSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let scope: PolicyRuleScope
    public let filePath: String
    public let projectName: String?
    public let cwd: String?
    public let pattern: String
    public let action: String // "deny" | "confirm" | "allow"
    public let reason: String
    public let enabled: Bool
    public let hitCount: Int
    public let excludeProjects: [String]?

    public var normalizedExcludeProjects: [String] {
        (excludeProjects ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private enum CodingKeys: String, CodingKey {
        case id, scope, filePath, projectName, cwd, pattern, action, reason, enabled, hitCount, excludeProjects
    }

    public static func fallbackStableId(
        scope: PolicyRuleScope,
        cwd: String?,
        filePath: String,
        pattern: String,
        action: String
    ) -> String {
        "\(scope.rawValue):\(cwd ?? filePath):\(pattern):\(action)"
    }

    public init(
        id: String = "",
        scope: PolicyRuleScope = .global,
        filePath: String = "",
        projectName: String? = nil,
        cwd: String? = nil,
        pattern: String = "",
        action: String = "confirm",
        reason: String = "",
        enabled: Bool = true,
        hitCount: Int = 0,
        excludeProjects: [String]? = nil
    ) {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = trimmedId.isEmpty
            ? Self.fallbackStableId(
                scope: scope,
                cwd: cwd,
                filePath: filePath,
                pattern: pattern,
                action: action
            )
            : trimmedId
        self.scope = scope
        self.filePath = filePath
        self.projectName = projectName
        self.cwd = cwd
        self.pattern = pattern
        self.action = action
        self.reason = reason
        self.enabled = enabled
        self.hitCount = hitCount
        self.excludeProjects = excludeProjects
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedScope = container.tolerant(PolicyRuleScope.self, forKey: .scope) ?? .global
        let decodedFilePath = container.tolerant(String.self, forKey: .filePath) ?? ""
        let decodedProjectName = container.tolerant(String.self, forKey: .projectName)
        let decodedCwd = container.tolerant(String.self, forKey: .cwd)
        let decodedPattern = container.tolerant(String.self, forKey: .pattern) ?? ""
        let decodedAction = container.tolerant(String.self, forKey: .action) ?? "confirm"
        let decodedReason = container.tolerant(String.self, forKey: .reason) ?? ""
        let decodedEnabled = container.tolerant(Bool.self, forKey: .enabled) ?? true
        let decodedHitCount = container.tolerant(Int.self, forKey: .hitCount) ?? 0
        let decodedExcludeProjects = container.tolerant([String].self, forKey: .excludeProjects)
        let decodedId = container.tolerant(String.self, forKey: .id)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        id = (decodedId?.isEmpty == false)
            ? decodedId!
            : Self.fallbackStableId(
                scope: decodedScope,
                cwd: decodedCwd,
                filePath: decodedFilePath,
                pattern: decodedPattern,
                action: decodedAction
            )
        scope = decodedScope
        filePath = decodedFilePath
        projectName = decodedProjectName
        cwd = decodedCwd
        pattern = decodedPattern
        action = decodedAction
        reason = decodedReason
        enabled = decodedEnabled
        hitCount = decodedHitCount
        excludeProjects = decodedExcludeProjects
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(scope, forKey: .scope)
        try container.encode(filePath, forKey: .filePath)
        try container.encodeIfPresent(projectName, forKey: .projectName)
        try container.encodeIfPresent(cwd, forKey: .cwd)
        try container.encode(pattern, forKey: .pattern)
        try container.encode(action, forKey: .action)
        try container.encode(reason, forKey: .reason)
        try container.encode(enabled, forKey: .enabled)
        try container.encode(hitCount, forKey: .hitCount)
        try container.encodeIfPresent(excludeProjects, forKey: .excludeProjects)
    }
}

/// 多语言可配置注释规范（对齐 packages/policy/src/types.ts CommentPolicyConfig）。
public struct CommentPolicyConfig: Codable, Sendable, Equatable {
    public var mode: String // "off" | "structured_only"
    public var allowUrls: Bool?
    public var allowIssueRefs: Bool?
    public var issueRefPattern: String?
    public var allowLanguageDocLinks: Bool?
    public var allowDocstrings: Bool?
    public var scope: String? // "added_lines_only" | "whole_file"

    public static let off = CommentPolicyConfig(
        mode: "off",
        allowUrls: true,
        allowIssueRefs: true,
        issueRefPattern: nil,
        allowLanguageDocLinks: true,
        allowDocstrings: true,
        scope: "added_lines_only"
    )

    public static let urlsOnly = CommentPolicyConfig(
        mode: "structured_only",
        allowUrls: true,
        allowIssueRefs: false,
        issueRefPattern: nil,
        allowLanguageDocLinks: false,
        allowDocstrings: false,
        scope: "added_lines_only"
    )

    public static let docLinksAndUrls = CommentPolicyConfig(
        mode: "structured_only",
        allowUrls: true,
        allowIssueRefs: true,
        issueRefPattern: nil,
        allowLanguageDocLinks: true,
        allowDocstrings: false,
        scope: "added_lines_only"
    )

    public var isActive: Bool {
        mode == "structured_only"
    }

    public init(
        mode: String = "off",
        allowUrls: Bool? = nil,
        allowIssueRefs: Bool? = nil,
        issueRefPattern: String? = nil,
        allowLanguageDocLinks: Bool? = nil,
        allowDocstrings: Bool? = nil,
        scope: String? = nil
    ) {
        self.mode = mode
        self.allowUrls = allowUrls
        self.allowIssueRefs = allowIssueRefs
        self.issueRefPattern = issueRefPattern
        self.allowLanguageDocLinks = allowLanguageDocLinks
        self.allowDocstrings = allowDocstrings
        self.scope = scope
    }

    private enum CodingKeys: String, CodingKey {
        case mode, allowUrls, allowIssueRefs, issueRefPattern
        case allowLanguageDocLinks, allowDocstrings, scope
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        mode = container.tolerant(String.self, forKey: .mode) ?? "off"
        allowUrls = container.tolerant(Bool.self, forKey: .allowUrls)
        allowIssueRefs = container.tolerant(Bool.self, forKey: .allowIssueRefs)
        issueRefPattern = container.tolerant(String.self, forKey: .issueRefPattern)
        allowLanguageDocLinks = container.tolerant(Bool.self, forKey: .allowLanguageDocLinks)
        allowDocstrings = container.tolerant(Bool.self, forKey: .allowDocstrings)
        scope = container.tolerant(String.self, forKey: .scope)
    }
}

public struct PersistedCodeRuleSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let scope: PolicyRuleScope
    public let filePath: String
    public let projectName: String?
    public let cwd: String?
    public let files: [String]
    public let exclude: [String]
    public let forbidPattern: String?
    public let forbidImportsFrom: [String]?
    public let commentPolicy: CommentPolicyConfig?
    public let protectPath: Bool
    public let ignoreCommentLines: Bool
    public let severity: String // "red" | "amber"
    public let reason: String
    public let fixHint: String?
    public let enabled: Bool
    public let source: String? // "manual" | "smartflow"
    public let assetId: String?
    public let hitCount: Int
    public let excludeProjects: [String]?

    public var normalizedExcludeProjects: [String] {
        (excludeProjects ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    public var normalizedForbidImportsFrom: [String] {
        (forbidImportsFrom ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private enum CodingKeys: String, CodingKey {
        case id, scope, filePath, projectName, cwd, files, exclude
        case forbidPattern, forbidImportsFrom, commentPolicy
        case protectPath, ignoreCommentLines, severity
        case reason, fixHint, enabled, source, assetId, hitCount, excludeProjects
    }

    public static func fallbackStableId(
        scope: PolicyRuleScope,
        cwd: String?,
        filePath: String,
        files: [String],
        forbidPattern: String?,
        protectPath: Bool
    ) -> String {
        "\(scope.rawValue):\(cwd ?? filePath):\(files.joined(separator: ",")):\(forbidPattern ?? ""):\(protectPath)"
    }

    public init(
        id: String = "",
        scope: PolicyRuleScope = .global,
        filePath: String = "",
        projectName: String? = nil,
        cwd: String? = nil,
        files: [String] = [],
        exclude: [String] = [],
        forbidPattern: String? = nil,
        forbidImportsFrom: [String]? = nil,
        commentPolicy: CommentPolicyConfig? = nil,
        protectPath: Bool = false,
        ignoreCommentLines: Bool = true,
        severity: String = "red",
        reason: String = "",
        fixHint: String? = nil,
        enabled: Bool = true,
        source: String? = nil,
        assetId: String? = nil,
        hitCount: Int = 0,
        excludeProjects: [String]? = nil
    ) {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = trimmedId.isEmpty
            ? Self.fallbackStableId(
                scope: scope,
                cwd: cwd,
                filePath: filePath,
                files: files,
                forbidPattern: forbidPattern,
                protectPath: protectPath
            )
            : trimmedId
        self.scope = scope
        self.filePath = filePath
        self.projectName = projectName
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
        self.enabled = enabled
        self.source = source
        self.assetId = assetId
        self.hitCount = hitCount
        self.excludeProjects = excludeProjects
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedScope = container.tolerant(PolicyRuleScope.self, forKey: .scope) ?? .global
        let decodedFilePath = container.tolerant(String.self, forKey: .filePath) ?? ""
        let decodedProjectName = container.tolerant(String.self, forKey: .projectName)
        let decodedCwd = container.tolerant(String.self, forKey: .cwd)
        let decodedFiles = container.tolerant([String].self, forKey: .files) ?? []
        let decodedExclude = container.tolerant([String].self, forKey: .exclude) ?? []
        let decodedForbidPattern = container.tolerant(String.self, forKey: .forbidPattern)
        let decodedForbidImportsFrom = container.lossyOptionalArray(String.self, forKey: .forbidImportsFrom)
        let decodedCommentPolicy = container.tolerant(CommentPolicyConfig.self, forKey: .commentPolicy)
        let decodedProtectPath = container.tolerant(Bool.self, forKey: .protectPath) ?? false
        let decodedIgnoreCommentLines = container.tolerant(Bool.self, forKey: .ignoreCommentLines) ?? true
        let decodedSeverity = container.tolerant(String.self, forKey: .severity) ?? "red"
        let decodedReason = container.tolerant(String.self, forKey: .reason) ?? ""
        let decodedFixHint = container.tolerant(String.self, forKey: .fixHint)
        let decodedEnabled = container.tolerant(Bool.self, forKey: .enabled) ?? true
        let decodedSource = container.tolerant(String.self, forKey: .source)
        let decodedAssetId = container.tolerant(String.self, forKey: .assetId)
        let decodedHitCount = container.tolerant(Int.self, forKey: .hitCount) ?? 0
        let decodedExcludeProjects = container.tolerant([String].self, forKey: .excludeProjects)
        let decodedId = container.tolerant(String.self, forKey: .id)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        id = (decodedId?.isEmpty == false)
            ? decodedId!
            : Self.fallbackStableId(
                scope: decodedScope,
                cwd: decodedCwd,
                filePath: decodedFilePath,
                files: decodedFiles,
                forbidPattern: decodedForbidPattern,
                protectPath: decodedProtectPath
            )
        scope = decodedScope
        filePath = decodedFilePath
        projectName = decodedProjectName
        cwd = decodedCwd
        files = decodedFiles
        exclude = decodedExclude
        forbidPattern = decodedForbidPattern
        forbidImportsFrom = decodedForbidImportsFrom
        commentPolicy = decodedCommentPolicy
        protectPath = decodedProtectPath
        ignoreCommentLines = decodedIgnoreCommentLines
        severity = decodedSeverity
        reason = decodedReason
        fixHint = decodedFixHint
        enabled = decodedEnabled
        source = decodedSource
        assetId = decodedAssetId
        hitCount = decodedHitCount
        excludeProjects = decodedExcludeProjects
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(scope, forKey: .scope)
        try container.encode(filePath, forKey: .filePath)
        try container.encodeIfPresent(projectName, forKey: .projectName)
        try container.encodeIfPresent(cwd, forKey: .cwd)
        try container.encode(files, forKey: .files)
        try container.encode(exclude, forKey: .exclude)
        try container.encodeIfPresent(forbidPattern, forKey: .forbidPattern)
        try container.encodeIfPresent(forbidImportsFrom, forKey: .forbidImportsFrom)
        try container.encodeIfPresent(commentPolicy, forKey: .commentPolicy)
        try container.encode(protectPath, forKey: .protectPath)
        try container.encode(ignoreCommentLines, forKey: .ignoreCommentLines)
        try container.encode(severity, forKey: .severity)
        try container.encode(reason, forKey: .reason)
        try container.encodeIfPresent(fixHint, forKey: .fixHint)
        try container.encode(enabled, forKey: .enabled)
        try container.encodeIfPresent(source, forKey: .source)
        try container.encodeIfPresent(assetId, forKey: .assetId)
        try container.encode(hitCount, forKey: .hitCount)
        try container.encodeIfPresent(excludeProjects, forKey: .excludeProjects)
    }
}

public struct PersistedDeliveryContractSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let scope: PolicyRuleScope
    public let filePath: String
    public let projectName: String?
    public let cwd: String?
    public let whenModified: [String]
    public let exclude: [String]
    public let requireVerify: [String]
    public let label: String
    public let verifyHint: String
    public let enabled: Bool
    public let source: String?
    public let assetId: String?
    public let hitCount: Int
    public let excludeProjects: [String]?

    public var normalizedExcludeProjects: [String] {
        (excludeProjects ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private enum CodingKeys: String, CodingKey {
        case id, scope, filePath, projectName, cwd
        case whenModified, exclude, requireVerify, label, verifyHint
        case enabled, source, assetId, hitCount, excludeProjects
    }

    public static func fallbackStableId(
        scope: PolicyRuleScope,
        cwd: String?,
        filePath: String,
        whenModified: [String],
        label: String
    ) -> String {
        "\(scope.rawValue):\(cwd ?? filePath):\(whenModified.joined(separator: ",")):\(label)"
    }

    public init(
        id: String = "",
        scope: PolicyRuleScope = .global,
        filePath: String = "",
        projectName: String? = nil,
        cwd: String? = nil,
        whenModified: [String] = [],
        exclude: [String] = [],
        requireVerify: [String] = [],
        label: String = "",
        verifyHint: String = "",
        enabled: Bool = true,
        source: String? = nil,
        assetId: String? = nil,
        hitCount: Int = 0,
        excludeProjects: [String]? = nil
    ) {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = trimmedId.isEmpty
            ? Self.fallbackStableId(
                scope: scope,
                cwd: cwd,
                filePath: filePath,
                whenModified: whenModified,
                label: label
            )
            : trimmedId
        self.scope = scope
        self.filePath = filePath
        self.projectName = projectName
        self.cwd = cwd
        self.whenModified = whenModified
        self.exclude = exclude
        self.requireVerify = requireVerify
        self.label = label
        self.verifyHint = verifyHint
        self.enabled = enabled
        self.source = source
        self.assetId = assetId
        self.hitCount = hitCount
        self.excludeProjects = excludeProjects
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedScope = container.tolerant(PolicyRuleScope.self, forKey: .scope) ?? .global
        let decodedFilePath = container.tolerant(String.self, forKey: .filePath) ?? ""
        let decodedProjectName = container.tolerant(String.self, forKey: .projectName)
        let decodedCwd = container.tolerant(String.self, forKey: .cwd)
        let decodedWhenModified = container.tolerant([String].self, forKey: .whenModified) ?? []
        let decodedExclude = container.tolerant([String].self, forKey: .exclude) ?? []
        let decodedRequireVerify = container.tolerant([String].self, forKey: .requireVerify) ?? []
        let decodedLabel = container.tolerant(String.self, forKey: .label) ?? ""
        let decodedVerifyHint = container.tolerant(String.self, forKey: .verifyHint) ?? ""
        let decodedEnabled = container.tolerant(Bool.self, forKey: .enabled) ?? true
        let decodedSource = container.tolerant(String.self, forKey: .source)
        let decodedAssetId = container.tolerant(String.self, forKey: .assetId)
        let decodedHitCount = container.tolerant(Int.self, forKey: .hitCount) ?? 0
        let decodedExcludeProjects = container.tolerant([String].self, forKey: .excludeProjects)
        let decodedId = container.tolerant(String.self, forKey: .id)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        id = (decodedId?.isEmpty == false)
            ? decodedId!
            : Self.fallbackStableId(
                scope: decodedScope,
                cwd: decodedCwd,
                filePath: decodedFilePath,
                whenModified: decodedWhenModified,
                label: decodedLabel
            )
        scope = decodedScope
        filePath = decodedFilePath
        projectName = decodedProjectName
        cwd = decodedCwd
        whenModified = decodedWhenModified
        exclude = decodedExclude
        requireVerify = decodedRequireVerify
        label = decodedLabel
        verifyHint = decodedVerifyHint
        enabled = decodedEnabled
        source = decodedSource
        assetId = decodedAssetId
        hitCount = decodedHitCount
        excludeProjects = decodedExcludeProjects
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(scope, forKey: .scope)
        try container.encode(filePath, forKey: .filePath)
        try container.encodeIfPresent(projectName, forKey: .projectName)
        try container.encodeIfPresent(cwd, forKey: .cwd)
        try container.encode(whenModified, forKey: .whenModified)
        try container.encode(exclude, forKey: .exclude)
        try container.encode(requireVerify, forKey: .requireVerify)
        try container.encode(label, forKey: .label)
        try container.encode(verifyHint, forKey: .verifyHint)
        try container.encode(enabled, forKey: .enabled)
        try container.encodeIfPresent(source, forKey: .source)
        try container.encodeIfPresent(assetId, forKey: .assetId)
        try container.encode(hitCount, forKey: .hitCount)
        try container.encodeIfPresent(excludeProjects, forKey: .excludeProjects)
    }
}

public struct ApprovalAuditSnapshot: Codable, Sendable, Equatable {
    public let records: [ApprovalAuditRecord]
    public let activeRules: [SessionAlwaysAllowRuleSummary]
    public let persistedRules: [PersistedCommandGuardSummary]
    public let persistedCodeRules: [PersistedCodeRuleSummary]
    public let persistedDeliveryContracts: [PersistedDeliveryContractSummary]
    public let globalPolicyPath: String?
    public let ts: Double

    public static let empty = ApprovalAuditSnapshot(
        records: [],
        activeRules: [],
        persistedRules: [],
        persistedCodeRules: [],
        persistedDeliveryContracts: [],
        globalPolicyPath: nil,
        ts: 0
    )

    private enum CodingKeys: String, CodingKey {
        case records, activeRules, persistedRules, persistedCodeRules, persistedDeliveryContracts, globalPolicyPath, ts
    }

    public init(
        records: [ApprovalAuditRecord] = [],
        activeRules: [SessionAlwaysAllowRuleSummary] = [],
        persistedRules: [PersistedCommandGuardSummary] = [],
        persistedCodeRules: [PersistedCodeRuleSummary] = [],
        persistedDeliveryContracts: [PersistedDeliveryContractSummary] = [],
        globalPolicyPath: String? = nil,
        ts: Double = 0
    ) {
        self.records = records
        self.activeRules = activeRules
        self.persistedRules = persistedRules
        self.persistedCodeRules = persistedCodeRules
        self.persistedDeliveryContracts = persistedDeliveryContracts
        self.globalPolicyPath = globalPolicyPath
        self.ts = ts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        records = container.tolerant([ApprovalAuditRecord].self, forKey: .records) ?? []
        activeRules = container.tolerant([SessionAlwaysAllowRuleSummary].self, forKey: .activeRules) ?? []
        persistedRules = container.tolerant([PersistedCommandGuardSummary].self, forKey: .persistedRules) ?? []
        persistedCodeRules = container.tolerant([PersistedCodeRuleSummary].self, forKey: .persistedCodeRules) ?? []
        persistedDeliveryContracts = container.tolerant([PersistedDeliveryContractSummary].self, forKey: .persistedDeliveryContracts) ?? []
        globalPolicyPath = container.tolerant(String.self, forKey: .globalPolicyPath)
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
    }
}

/// 一条触发了 Vigil 规则拦截的策略来源分类。
public enum InteractionPolicyRuleSource: String, Codable, Sendable, Equatable {
    case dangerousCommand = "dangerous_command"
    case gitPushRelease = "git_push_release"
    case headlessGit = "headless_git"
    case securityGuard = "security_guard"
    case immuneGuard = "immune_guard"
    case skillGate = "skill_gate"
    case commandGuard = "command_guard"
}

/// 一条触发了 Vigil 命令规则的作用域来源。
public enum InteractionPolicyRuleOriginScope: String, Codable, Sendable, Equatable {
    case global
    case privateProject = "private_project"
    case repo
}

/// 后端计算的命令高亮区间（相对于 `InteractionRequest.command` 的 UTF-16 偏移）。
public struct CommandHighlightSpan: Codable, Sendable, Hashable {
    public let start: Int
    public let end: Int

    public init(start: Int, end: Int) {
        self.start = start
        self.end = end
    }
}

/// 后端计算的推送前内联改写检测结果。
public struct PrePushInlineMutationInfo: Codable, Sendable, Hashable {
    public let matched: Bool
    public let kind: String
    public let summary: String

    public init(matched: Bool, kind: String, summary: String) {
        self.matched = matched
        self.kind = kind
        self.summary = summary
    }
}

/// 一条待用户处理的交互请求（权限确认 / 问答）。
public struct InteractionRequest: Codable, Sendable, Identifiable, Equatable {
    public var id: String { requestId }

    public let requestId: String
    public let kind: InteractionKind
    public let agentType: String
    public let sessionId: String
    public let cwd: String
    public let projectName: String
    public let toolName: String
    public let createdAt: Double
    public let expiresAt: Double
    /// `kind == .permission` 时有值：等待确认的那条命令。
    public let command: String?
    public let reason: String?
    public let terminal: TerminalRoutingHint?
    /// `kind == .question` 时有值：一道或多道题。
    public let questions: [InteractionQuestionItem]?
    /// v1.5：0-Token 审批决策简报（旧版 daemon 不发 → nil）。
    public let brief: ApprovalDecisionBrief?
    public let origin: ApprovalOrigin?
    public let transport: ApprovalTransport?
    public let presentationMode: InteractionPresentationMode?
    public let policyRuleLabel: String?
    public let policyRuleSource: InteractionPolicyRuleSource?
    public let policyRuleOriginScope: InteractionPolicyRuleOriginScope?
    public let previousFailureLabel: String?
    public let previousFailureReason: String?
    public let matchedCommandSpans: [CommandHighlightSpan]?
    public let prePushInlineMutation: PrePushInlineMutationInfo?
    public let policyRuleSources: [String]?

    private enum CodingKeys: String, CodingKey {
        case requestId, kind, agentType, sessionId, cwd, projectName, toolName
        case createdAt, expiresAt, command, reason, terminal, questions, brief
        case origin, transport, presentationMode, policyRuleLabel
        case policyRuleSource, policyRuleOriginScope
        case previousFailureLabel, previousFailureReason
        case matchedCommandSpans, prePushInlineMutation, policyRuleSources
    }

    public init(
        requestId: String,
        kind: InteractionKind,
        agentType: String = "pi",
        sessionId: String = "",
        cwd: String = "",
        projectName: String = "",
        toolName: String = "",
        createdAt: Double = 0,
        expiresAt: Double = 0,
        command: String? = nil,
        reason: String? = nil,
        terminal: TerminalRoutingHint? = nil,
        questions: [InteractionQuestionItem]? = nil,
        brief: ApprovalDecisionBrief? = nil,
        origin: ApprovalOrigin? = nil,
        transport: ApprovalTransport? = nil,
        presentationMode: InteractionPresentationMode? = nil,
        policyRuleLabel: String? = nil,
        policyRuleSource: InteractionPolicyRuleSource? = nil,
        policyRuleOriginScope: InteractionPolicyRuleOriginScope? = nil,
        previousFailureLabel: String? = nil,
        previousFailureReason: String? = nil,
        matchedCommandSpans: [CommandHighlightSpan]? = nil,
        prePushInlineMutation: PrePushInlineMutationInfo? = nil,
        policyRuleSources: [String]? = nil
    ) {
        self.requestId = requestId
        self.kind = kind
        self.agentType = agentType
        self.sessionId = sessionId
        self.cwd = cwd
        self.projectName = projectName
        self.toolName = toolName
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.command = command
        self.reason = reason
        self.terminal = terminal
        self.questions = questions
        self.brief = brief
        self.origin = origin
        self.transport = transport
        self.presentationMode = presentationMode
        self.policyRuleLabel = policyRuleLabel
        self.policyRuleSource = policyRuleSource
        self.policyRuleOriginScope = policyRuleOriginScope
        self.previousFailureLabel = previousFailureLabel
        self.previousFailureReason = previousFailureReason
        self.matchedCommandSpans = matchedCommandSpans
        self.prePushInlineMutation = prePushInlineMutation
        self.policyRuleSources = policyRuleSources
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? UUID().uuidString
        kind = container.tolerant(InteractionKind.self, forKey: .kind) ?? .question
        agentType = container.tolerant(String.self, forKey: .agentType) ?? "pi"
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        toolName = container.tolerant(String.self, forKey: .toolName) ?? ""
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
        expiresAt = container.tolerant(Double.self, forKey: .expiresAt) ?? 0
        command = container.tolerant(String.self, forKey: .command)
        reason = container.tolerant(String.self, forKey: .reason)
        terminal = container.tolerant(TerminalRoutingHint.self, forKey: .terminal)
        questions = container.tolerant([InteractionQuestionItem].self, forKey: .questions)
        brief = container.tolerant(ApprovalDecisionBrief.self, forKey: .brief)
        origin = container.tolerant(ApprovalOrigin.self, forKey: .origin)
        transport = container.tolerant(ApprovalTransport.self, forKey: .transport)
        presentationMode = container.tolerant(InteractionPresentationMode.self, forKey: .presentationMode)
        policyRuleLabel = container.tolerant(String.self, forKey: .policyRuleLabel)
        policyRuleSource = container.tolerant(InteractionPolicyRuleSource.self, forKey: .policyRuleSource)
        policyRuleOriginScope = container.tolerant(InteractionPolicyRuleOriginScope.self, forKey: .policyRuleOriginScope)
        previousFailureLabel = container.tolerant(String.self, forKey: .previousFailureLabel)
        previousFailureReason = container.tolerant(String.self, forKey: .previousFailureReason)
        matchedCommandSpans = container.tolerant([CommandHighlightSpan].self, forKey: .matchedCommandSpans)
        prePushInlineMutation = container.tolerant(PrePushInlineMutationInfo.self, forKey: .prePushInlineMutation)
        policyRuleSources = container.tolerant([String].self, forKey: .policyRuleSources)
    }

    public struct ResolvedApprovalPipeline: Sendable, Equatable {
        public let origin: ApprovalOrigin
        public let transport: ApprovalTransport
        public let mode: InteractionPresentationMode
    }

    public var resolvedPipeline: ResolvedApprovalPipeline {
        let isAxPrefix = requestId.hasPrefix("agy-ax:")
        let resolvedOrigin: ApprovalOrigin = origin ?? (
            isAxPrefix
                ? .hostNativePrompt
                : (kind == .question
                    ? .hostNativePrompt
                    : ((reason?.contains("仓库门禁") == true || reason?.contains("红线") == true)
                        ? .vigilPolicyHook
                        : .hostNativePrompt))
        )
        let resolvedTransport: ApprovalTransport = transport ?? (isAxPrefix ? .axMirror : .protocolHook)
        let resolvedMode: InteractionPresentationMode
        if let presentationMode {
            resolvedMode = presentationMode
        } else if kind == .question {
            resolvedMode = (questions?.contains(where: \.isMultiSelect) == true) ? .multiSelect : .singleSelect
        } else if toolName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "") == "exitplanmode" {
            resolvedMode = .planReview
        } else if resolvedOrigin == .vigilPolicyHook {
            resolvedMode = .policyGate
        } else {
            resolvedMode = .hostPermission
        }
        return ResolvedApprovalPipeline(
            origin: resolvedOrigin,
            transport: resolvedTransport,
            mode: resolvedMode
        )
    }

    /// 协议里其余时间戳都是毫秒；这里再兼容一次秒级（小于 1e11 视为秒），
    /// 免得上游一个单位写错就让倒计时变成「剩 1745 万秒」。
    private static func normalisedMilliseconds(_ raw: Double) -> Double {
        guard raw > 0 else { return 0 }
        return raw < 100_000_000_000 ? raw * 1000 : raw
    }

    public var createdTimestampMs: Double { Self.normalisedMilliseconds(createdAt) }
    public var expiresTimestampMs: Double { Self.normalisedMilliseconds(expiresAt) }

    /// 是否已经过期（没有 expiresAt 的请求永不过期）。
    public func isExpired(now: Date = Date()) -> Bool {
        let deadline = expiresTimestampMs
        guard deadline > 0 else { return false }
        return now.timeIntervalSince1970 * 1000 >= deadline
    }

    /// 是否为 Vigil 内置门禁审批（如无窗 `git push`/`git commit` 防乱推护栏、高危命令/仓库规则门禁）：
    /// 宿主原生界面里没有对应弹窗，必须由用户在 Vigil 中显式确认，绝不能因外部点击、失焦或免打扰自动消失。
    public var requiresMandatoryConfirmation: Bool {
        !isExpired() && (origin == .vigilPolicyHook || presentationMode == .policyGate)
    }

    /// 剩余可交互秒数（向上取整）；没有 expiresAt 时返回 nil。
    public func remainingSeconds(now: Date = Date()) -> Int? {
        let deadline = expiresTimestampMs
        guard deadline > 0 else { return nil }
        let remainingMs = deadline - now.timeIntervalSince1970 * 1000
        return max(0, Int((remainingMs / 1000).rounded(.up)))
    }

    /// 卡片 / 冒泡上给用户看的项目名（daemon 没发 projectName 时回落到 cwd 末段）。
    public var displayProjectName: String {
        let trimmed = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let tail = cwd.split(separator: "/").last.map(String.init) ?? ""
        return tail.isEmpty ? "未命名项目" : tail
    }

    /// 权限确认卡里那句「要不要执行」的短标题。
    public var permissionHeadline: String {
        let tool = toolName.trimmingCharacters(in: .whitespacesAndNewlines)
        return tool.isEmpty ? "Agent 想执行一条命令" : "Agent 想用 \(tool) 执行命令"
    }
}

/// 用户对某一道题的回答。
public struct InteractionAnswer: Codable, Sendable, Equatable {
    public let questionIndex: Int
    public let selectedOptions: [String]
    public let customText: String?
    public let skipped: Bool?

    public init(
        questionIndex: Int,
        selectedOptions: [String],
        customText: String? = nil,
        skipped: Bool? = nil
    ) {
        self.questionIndex = questionIndex
        self.selectedOptions = selectedOptions
        self.customText = customText
        self.skipped = skipped
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        questionIndex = container.tolerant(Int.self, forKey: .questionIndex) ?? 0
        selectedOptions = container.tolerant([String].self, forKey: .selectedOptions) ?? []
        customText = container.tolerant(String.self, forKey: .customText)
        skipped = container.tolerant(Bool.self, forKey: .skipped)
    }

    private enum CodingKeys: String, CodingKey {
        case questionIndex, selectedOptions, customText, skipped
    }
}

public enum InteractionAction: String, Codable, Sendable, Equatable {
    case allow
    case alwaysAllow = "always_allow"
    case deny
    case answer
    /// 交回原窗口（终端 / AGY 原生弹窗）处理，灵动岛只做「提醒 + 一键退让」。
    case fallbackNative = "fallback_native"

    public var label: String {
        switch self {
        case .allow: return "允许执行"
        case .alwaysAllow: return "始终允许"
        case .deny: return "拒绝"
        case .answer: return "提交回答"
        case .fallbackNative: return "去原窗口"
        }
    }

    /// 未知动作（未来 daemon 新增）按「交回原窗口」处理：永远不误放行一条命令。
    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = InteractionAction(rawValue: raw) ?? .fallbackNative
    }
}

/// 灵动岛回给 daemon 的裁决结果。
public struct InteractionResponse: Codable, Sendable, Equatable {
    public let requestId: String
    public let action: InteractionAction
    public let reason: String?
    public let answers: [InteractionAnswer]?
    public let persistDenyRule: Bool?
    public let denyRulePattern: String?
    public let diffFileCount: Int?
    public let hasPrePushWarning: Bool?

    private enum CodingKeys: String, CodingKey {
        case requestId, action, reason, answers, persistDenyRule, denyRulePattern
        case diffFileCount, hasPrePushWarning
    }

    public init(
        requestId: String,
        action: InteractionAction,
        reason: String? = nil,
        answers: [InteractionAnswer]? = nil,
        persistDenyRule: Bool? = nil,
        denyRulePattern: String? = nil,
        diffFileCount: Int? = nil,
        hasPrePushWarning: Bool? = nil
    ) {
        self.requestId = requestId
        self.action = action
        self.reason = reason
        self.answers = answers
        self.persistDenyRule = persistDenyRule
        self.denyRulePattern = denyRulePattern
        self.diffFileCount = diffFileCount
        self.hasPrePushWarning = hasPrePushWarning
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
        action = container.tolerant(InteractionAction.self, forKey: .action) ?? .fallbackNative
        reason = container.tolerant(String.self, forKey: .reason)
        answers = container.tolerant([InteractionAnswer].self, forKey: .answers)
        persistDenyRule = container.tolerant(Bool.self, forKey: .persistDenyRule)
        denyRulePattern = container.tolerant(String.self, forKey: .denyRulePattern)
        diffFileCount = container.tolerant(Int.self, forKey: .diffFileCount)
        hasPrePushWarning = container.tolerant(Bool.self, forKey: .hasPrePushWarning)
    }
}

// ============================================================================
// SSOT 灵动岛状态（由 daemon 统一下发，前端零推理直接消费）
// ============================================================================

public enum NotchDotTone: String, Codable, Equatable, Sendable {
    case idle
    case active
    case watch
    case alert
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = NotchDotTone(rawValue: raw) ?? .unknown
    }
}

public struct NotchPillState: Codable, Equatable, Sendable {
    public let isBouncing: Bool
    public let dotTone: NotchDotTone
    public let brandAgentType: String
    public let activeTaskCount: Int
    public let focusWorkspaceId: String?
    public let workspaceCount: Int

    private enum CodingKeys: String, CodingKey {
        case isBouncing, dotTone, brandAgentType, activeTaskCount, focusWorkspaceId, workspaceCount
    }

    public init(
        isBouncing: Bool,
        dotTone: NotchDotTone,
        brandAgentType: String,
        activeTaskCount: Int,
        focusWorkspaceId: String? = nil,
        workspaceCount: Int = 0
    ) {
        self.isBouncing = isBouncing
        self.dotTone = dotTone
        self.brandAgentType = brandAgentType
        self.activeTaskCount = activeTaskCount
        self.focusWorkspaceId = focusWorkspaceId
        self.workspaceCount = workspaceCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        isBouncing = container.tolerant(Bool.self, forKey: .isBouncing) ?? false
        dotTone = container.tolerant(NotchDotTone.self, forKey: .dotTone) ?? .idle
        brandAgentType = container.tolerant(String.self, forKey: .brandAgentType) ?? "pi"
        activeTaskCount = container.tolerant(Int.self, forKey: .activeTaskCount) ?? 0
        focusWorkspaceId = container.tolerant(String.self, forKey: .focusWorkspaceId)
        workspaceCount = container.tolerant(Int.self, forKey: .workspaceCount) ?? 0
    }
}

// ============================================================================
// SmartFlow 经验资产沉淀工作台协议（冷启动历史回放 + 增量提炼）
// ============================================================================

public enum AssetCandidateTier: String, Codable, Sendable, Equatable {
    case repoRule = "repo_rule"
    case featureBrief = "feature_brief"
    case globalStage = "global_stage"

    public var label: String {
        switch self {
        case .repoRule: return "仓库规范"
        case .featureBrief: return "需求手册"
        case .globalStage: return "通用规范"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetCandidateTier(rawValue: raw) ?? .repoRule
    }
}

public enum AssetExportKind: String, Codable, Sendable, Equatable {
    case l1Rule = "l1_rule"
    case featureBrief = "feature_brief"
    case l2Skill = "l2_skill"
    case l3Hook = "l3_hook"

    public var label: String {
        switch self {
        case .l1Rule: return "规范手册"
        case .featureBrief: return "需求对齐手册"
        case .l2Skill: return "可执行脚本"
        case .l3Hook: return "命令拦截"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetExportKind(rawValue: raw) ?? .l1Rule
    }
}

public enum AssetCandidateSource: String, Codable, Sendable, Equatable {
    case verdictCluster = "verdict_cluster"
    case minedSignal = "mined_signal"
    case liveCorrection = "live_correction"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetCandidateSource(rawValue: raw) ?? .verdictCluster
    }
}

public enum AssetWriteMode: String, Codable, Sendable, Equatable {
    case append
    case create

    public var label: String {
        switch self {
        case .append: return "追加写入"
        case .create: return "生成文件"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetWriteMode(rawValue: raw) ?? .append
    }
}

public struct AssetEvidenceSnippet: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let timestamp: Double
    public let quote: String
    public let contextNote: String?

    private enum CodingKeys: String, CodingKey {
        case id, timestamp, quote, contextNote
    }

    public init(id: String, timestamp: Double = 0, quote: String, contextNote: String? = nil) {
        self.id = id
        self.timestamp = timestamp
        self.quote = quote
        self.contextNote = contextNote
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        timestamp = container.tolerant(Double.self, forKey: .timestamp) ?? 0
        quote = container.tolerant(String.self, forKey: .quote) ?? ""
        contextNote = container.tolerant(String.self, forKey: .contextNote)
    }
}

public struct AssetTargetOption: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let exportKind: AssetExportKind
    public let targetPath: String
    public let displayTargetPath: String
    public let writeMode: AssetWriteMode
    public let draftContent: String
    public let previewDiff: String
    public let canWrite: Bool

    private enum CodingKeys: String, CodingKey {
        case id, label, exportKind, targetPath, displayTargetPath, writeMode, draftContent, previewDiff, canWrite
    }

    public init(
        id: String,
        label: String,
        exportKind: AssetExportKind = .l1Rule,
        targetPath: String,
        displayTargetPath: String,
        writeMode: AssetWriteMode = .append,
        draftContent: String,
        previewDiff: String = "",
        canWrite: Bool = true
    ) {
        self.id = id
        self.label = label
        self.exportKind = exportKind
        self.targetPath = targetPath
        self.displayTargetPath = displayTargetPath
        self.writeMode = writeMode
        self.draftContent = draftContent
        self.previewDiff = previewDiff
        self.canWrite = canWrite
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        label = container.tolerant(String.self, forKey: .label) ?? "默认目标"
        exportKind = container.tolerant(AssetExportKind.self, forKey: .exportKind) ?? .l1Rule
        targetPath = container.tolerant(String.self, forKey: .targetPath) ?? ""
        displayTargetPath = container.tolerant(String.self, forKey: .displayTargetPath) ?? targetPath
        writeMode = container.tolerant(AssetWriteMode.self, forKey: .writeMode) ?? .append
        draftContent = container.tolerant(String.self, forKey: .draftContent) ?? ""
        previewDiff = container.tolerant(String.self, forKey: .previewDiff) ?? ""
        canWrite = container.tolerant(Bool.self, forKey: .canWrite) ?? false
    }
}

public enum AssetReviewVerdict: String, Codable, Sendable, Equatable {
    case promote
    case narrowScope = "narrow_scope"
    case redundant
    case lowValue = "low_value"

    public var label: String {
        switch self {
        case .promote: return "建议落地"
        case .narrowScope: return "建议收窄范围"
        case .redundant: return "已被现有规则覆盖"
        case .lowValue: return "价值偏低"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetReviewVerdict(rawValue: raw) ?? .narrowScope
    }
}

public struct AssetReviewPreviewExample: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(outcome):\(input)" }

    public let input: String
    public let outcome: String

    private enum CodingKeys: String, CodingKey {
        case input, outcome
    }

    public init(input: String, outcome: String) {
        self.input = input
        self.outcome = outcome
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        input = container.tolerant(String.self, forKey: .input) ?? ""
        outcome = container.tolerant(String.self, forKey: .outcome) ?? "allow"
    }
}

public struct AssetReviewProposal: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let exportKind: AssetExportKind
    public let title: String
    public let draftContent: String
    public let targetOptionId: String?
    public let previewExamples: [AssetReviewPreviewExample]?

    private enum CodingKeys: String, CodingKey {
        case id, label, exportKind, title, draftContent, targetOptionId, previewExamples
    }

    public init(
        id: String,
        label: String,
        exportKind: AssetExportKind = .l1Rule,
        title: String,
        draftContent: String,
        targetOptionId: String? = nil,
        previewExamples: [AssetReviewPreviewExample]? = nil
    ) {
        self.id = id
        self.label = label
        self.exportKind = exportKind
        self.title = title
        self.draftContent = draftContent
        self.targetOptionId = targetOptionId
        self.previewExamples = previewExamples
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        label = container.tolerant(String.self, forKey: .label) ?? ""
        exportKind = container.tolerant(AssetExportKind.self, forKey: .exportKind) ?? .l1Rule
        title = container.tolerant(String.self, forKey: .title) ?? ""
        draftContent = container.tolerant(String.self, forKey: .draftContent) ?? ""
        targetOptionId = container.tolerant(String.self, forKey: .targetOptionId)
        previewExamples = container.tolerant([AssetReviewPreviewExample].self, forKey: .previewExamples)
    }
}

public struct AssetReviewCoveredBy: Codable, Sendable, Equatable {
    public let filePath: String
    public let excerpt: String

    private enum CodingKeys: String, CodingKey {
        case filePath, excerpt
    }

    public init(filePath: String, excerpt: String) {
        self.filePath = filePath
        self.excerpt = excerpt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        filePath = container.tolerant(String.self, forKey: .filePath) ?? ""
        excerpt = container.tolerant(String.self, forKey: .excerpt) ?? ""
    }
}

public struct AssetAiReview: Codable, Sendable, Equatable {
    public let candidateId: String
    public let sourceDigest: String
    public let modelId: String
    public let verdict: AssetReviewVerdict
    public let summary: String
    public let whyDistilled: String?
    public let applicability: String?
    public let adoptionAdvice: String?
    public let risks: [String]
    public let coveredBy: AssetReviewCoveredBy?
    public let proposals: [AssetReviewProposal]
    public let reviewedAt: Double

    private enum CodingKeys: String, CodingKey {
        case candidateId, sourceDigest, modelId, verdict, summary
        case whyDistilled, applicability, adoptionAdvice
        case risks, coveredBy, proposals, reviewedAt
    }

    public init(
        candidateId: String,
        sourceDigest: String,
        modelId: String,
        verdict: AssetReviewVerdict,
        summary: String,
        whyDistilled: String? = nil,
        applicability: String? = nil,
        adoptionAdvice: String? = nil,
        risks: [String] = [],
        coveredBy: AssetReviewCoveredBy? = nil,
        proposals: [AssetReviewProposal] = [],
        reviewedAt: Double = 0
    ) {
        self.candidateId = candidateId
        self.sourceDigest = sourceDigest
        self.modelId = modelId
        self.verdict = verdict
        self.summary = summary
        self.whyDistilled = whyDistilled
        self.applicability = applicability
        self.adoptionAdvice = adoptionAdvice
        self.risks = risks
        self.coveredBy = coveredBy
        self.proposals = proposals
        self.reviewedAt = reviewedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        candidateId = container.tolerant(String.self, forKey: .candidateId) ?? ""
        sourceDigest = container.tolerant(String.self, forKey: .sourceDigest) ?? ""
        modelId = container.tolerant(String.self, forKey: .modelId) ?? ""
        verdict = container.tolerant(AssetReviewVerdict.self, forKey: .verdict) ?? .narrowScope
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        whyDistilled = container.tolerant(String.self, forKey: .whyDistilled)
        applicability = container.tolerant(String.self, forKey: .applicability)
        adoptionAdvice = container.tolerant(String.self, forKey: .adoptionAdvice)
        risks = container.tolerant([String].self, forKey: .risks) ?? []
        coveredBy = container.tolerant(AssetReviewCoveredBy.self, forKey: .coveredBy)
        proposals = container.tolerant([AssetReviewProposal].self, forKey: .proposals) ?? []
        reviewedAt = container.tolerant(Double.self, forKey: .reviewedAt) ?? 0
    }
}

public enum AssetDismissReason: String, Codable, Sendable, Equatable {
    case oneOff = "one_off"
    case tooBroad = "too_broad"
    case lowValue = "low_value"
    case covered
    case other

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetDismissReason(rawValue: raw) ?? .other
    }
}

public struct AssetOverrideDraft: Codable, Sendable, Equatable {
    public let title: String?
    public let draftContent: String
    public let exportKind: AssetExportKind?
    public let origin: String

    private enum CodingKeys: String, CodingKey {
        case title, draftContent, exportKind, origin
    }

    public init(
        title: String? = nil,
        draftContent: String,
        exportKind: AssetExportKind? = nil,
        origin: String = "user_edited"
    ) {
        self.title = title
        self.draftContent = draftContent
        self.exportKind = exportKind
        self.origin = origin
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        title = container.tolerant(String.self, forKey: .title)
        draftContent = container.tolerant(String.self, forKey: .draftContent) ?? ""
        exportKind = container.tolerant(AssetExportKind.self, forKey: .exportKind)
        origin = container.tolerant(String.self, forKey: .origin) ?? "user_edited"
    }
}

public struct GateDecisionStep: Codable, Sendable, Equatable {
    public let gateId: String
    public let gateLabel: String
    public let outcome: String
    public let reason: String

    private enum CodingKeys: String, CodingKey {
        case gateId, gateLabel, outcome, reason
    }

    public init(
        gateId: String = "",
        gateLabel: String = "",
        outcome: String = "pass",
        reason: String = ""
    ) {
        self.gateId = gateId
        self.gateLabel = gateLabel
        self.outcome = outcome
        self.reason = reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        gateId = container.tolerant(String.self, forKey: .gateId) ?? ""
        gateLabel = container.tolerant(String.self, forKey: .gateLabel) ?? ""
        outcome = container.tolerant(String.self, forKey: .outcome) ?? "skipped"
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
    }
}

public struct AssetShadowReplaySummary: Codable, Sendable, Equatable {
    public let windowDays: Int
    public let scannedInvocations: Int
    public let matchedFailureCount: Int
    public let potentialFalsePositiveCount: Int
    public let falsePositiveRate: Double?
    public let estimatedAvoidedTokens: Int
    public let confidenceLevel: String
    public let headline: String
    public let sampleMatches: [String]
    public let verified: Bool?
    public let sampleFalsePositives: [String]
    public let overBroadWarning: String?

    private enum CodingKeys: String, CodingKey {
        case windowDays, scannedInvocations, matchedFailureCount
        case potentialFalsePositiveCount, falsePositiveRate, estimatedAvoidedTokens
        case confidenceLevel, headline, sampleMatches
        case verified, sampleFalsePositives, overBroadWarning
    }

    public init(
        windowDays: Int = 30,
        scannedInvocations: Int = 0,
        matchedFailureCount: Int = 0,
        potentialFalsePositiveCount: Int = 0,
        falsePositiveRate: Double? = nil,
        estimatedAvoidedTokens: Int = 0,
        confidenceLevel: String = "insufficient",
        headline: String = "",
        sampleMatches: [String] = [],
        verified: Bool? = nil,
        sampleFalsePositives: [String] = [],
        overBroadWarning: String? = nil
    ) {
        self.windowDays = windowDays
        self.scannedInvocations = scannedInvocations
        self.matchedFailureCount = matchedFailureCount
        self.potentialFalsePositiveCount = potentialFalsePositiveCount
        self.falsePositiveRate = falsePositiveRate
        self.estimatedAvoidedTokens = estimatedAvoidedTokens
        self.confidenceLevel = confidenceLevel
        self.headline = headline
        self.sampleMatches = sampleMatches
        self.verified = verified
        self.sampleFalsePositives = sampleFalsePositives
        self.overBroadWarning = overBroadWarning
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        windowDays = container.tolerant(Int.self, forKey: .windowDays) ?? 30
        scannedInvocations = container.tolerant(Int.self, forKey: .scannedInvocations) ?? 0
        matchedFailureCount = container.tolerant(Int.self, forKey: .matchedFailureCount) ?? 0
        potentialFalsePositiveCount = container.tolerant(Int.self, forKey: .potentialFalsePositiveCount) ?? 0
        falsePositiveRate = container.tolerant(Double.self, forKey: .falsePositiveRate)
        estimatedAvoidedTokens = container.tolerant(Int.self, forKey: .estimatedAvoidedTokens) ?? 0
        confidenceLevel = container.tolerant(String.self, forKey: .confidenceLevel) ?? "insufficient"
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        sampleMatches = container.tolerant([String].self, forKey: .sampleMatches) ?? []
        verified = container.tolerant(Bool.self, forKey: .verified)
        sampleFalsePositives = container.tolerant([String].self, forKey: .sampleFalsePositives) ?? []
        overBroadWarning = container.tolerant(String.self, forKey: .overBroadWarning)
    }
}

public struct AssetCandidate: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let fingerprint: String
    public let source: AssetCandidateSource
    public let tier: AssetCandidateTier
    public let exportKind: AssetExportKind
    public let scope: String
    public let projectName: String
    public let projectCwd: String?
    public let featureKey: String?
    public let categoryLabel: String
    public let title: String
    public let draftContent: String
    public let targetPath: String
    public let displayTargetPath: String
    public let writeMode: AssetWriteMode
    public let previewDiff: String
    public let canWrite: Bool
    public let targetOptions: [AssetTargetOption]?
    public let hitCount: Int
    public let distinctSessionCount: Int
    public let totalFollowupTokens: Int
    public let confidence: Double
    public let latestAt: Double
    public let evidences: [AssetEvidenceSnippet]
    public let sourceDigest: String?
    public let aiReview: AssetAiReview?
    public let shadowReplay: AssetShadowReplaySummary?
    public let detectorId: String?
    public let detectorLabel: String?
    public let decisionTrace: [GateDecisionStep]
    public let overBroadWarning: String?
    public let downgradedFromL3Reason: String?
    public let triggeredInLiveFlow: Bool
    public let originModel: String?
    public let precomputedCleanedDiffLines: [String]
    public let precomputedL3HookLines: [String]

    private static let smartflowCommentRegex = try? NSRegularExpression(
        pattern: #"\s*<!--\s*smartflow-asset:[^>]*-->"#
    )
    private static let trailingWhitespaceRegex = try? NSRegularExpression(pattern: #"\s+$"#)
    private static let diffMarkerRegex = try? NSRegularExpression(pattern: #"^[+\-]\s*"#)
    private static let boundaryAnchorRegex = try? NSRegularExpression(pattern: #"^\^|\$$"#)
    private static let multiWhitespaceRegex = try? NSRegularExpression(pattern: #"\s+"#)

    private enum CodingKeys: String, CodingKey {
        case id, fingerprint, source, tier, exportKind, scope, projectName, projectCwd
        case featureKey, categoryLabel, title, draftContent, targetPath, displayTargetPath
        case writeMode, previewDiff, canWrite, targetOptions, hitCount, distinctSessionCount
        case totalFollowupTokens, confidence, latestAt, evidences, sourceDigest, aiReview, shadowReplay
        case detectorId, detectorLabel, decisionTrace, overBroadWarning
        case downgradedFromL3Reason, triggeredInLiveFlow, originModel
    }

    public init(
        id: String,
        fingerprint: String,
        source: AssetCandidateSource = .verdictCluster,
        tier: AssetCandidateTier = .repoRule,
        exportKind: AssetExportKind = .l1Rule,
        scope: String = "project",
        projectName: String,
        projectCwd: String? = nil,
        featureKey: String? = nil,
        categoryLabel: String = "协作红线",
        title: String,
        draftContent: String,
        targetPath: String,
        displayTargetPath: String,
        writeMode: AssetWriteMode = .append,
        previewDiff: String = "",
        canWrite: Bool = true,
        targetOptions: [AssetTargetOption]? = nil,
        hitCount: Int = 1,
        distinctSessionCount: Int = 1,
        totalFollowupTokens: Int = 0,
        confidence: Double = 0.85,
        latestAt: Double = 0,
        evidences: [AssetEvidenceSnippet] = [],
        sourceDigest: String? = nil,
        aiReview: AssetAiReview? = nil,
        shadowReplay: AssetShadowReplaySummary? = nil,
        detectorId: String? = nil,
        detectorLabel: String? = nil,
        decisionTrace: [GateDecisionStep] = [],
        overBroadWarning: String? = nil,
        downgradedFromL3Reason: String? = nil,
        triggeredInLiveFlow: Bool = false,
        originModel: String? = nil
    ) {
        self.id = id
        self.fingerprint = fingerprint
        self.source = source
        self.tier = tier
        self.exportKind = exportKind
        self.scope = scope
        self.projectName = projectName
        self.projectCwd = projectCwd
        self.featureKey = featureKey
        self.categoryLabel = categoryLabel
        self.title = title
        self.draftContent = draftContent
        self.targetPath = targetPath
        self.displayTargetPath = displayTargetPath
        self.writeMode = writeMode
        self.previewDiff = previewDiff
        self.canWrite = canWrite
        self.targetOptions = targetOptions
        self.hitCount = hitCount
        self.distinctSessionCount = distinctSessionCount
        self.totalFollowupTokens = totalFollowupTokens
        self.confidence = confidence
        self.latestAt = latestAt
        self.evidences = evidences
        self.sourceDigest = sourceDigest
        self.aiReview = aiReview
        self.shadowReplay = shadowReplay
        self.detectorId = detectorId
        self.detectorLabel = detectorLabel
        self.decisionTrace = decisionTrace
        self.overBroadWarning = overBroadWarning
        self.downgradedFromL3Reason = downgradedFromL3Reason
        self.triggeredInLiveFlow = triggeredInLiveFlow
        self.originModel = originModel
        let rawDiff = previewDiff.isEmpty ? draftContent : previewDiff
        self.precomputedCleanedDiffLines = Self.computeCleanedDiffLines(from: rawDiff)
        self.precomputedL3HookLines = exportKind == .l3Hook
            ? Self.formatL3HookPreviewLines(previewDiff: previewDiff, draftContent: draftContent)
            : []
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        fingerprint = container.tolerant(String.self, forKey: .fingerprint) ?? id
        source = container.tolerant(AssetCandidateSource.self, forKey: .source) ?? .verdictCluster
        tier = container.tolerant(AssetCandidateTier.self, forKey: .tier) ?? .repoRule
        exportKind = container.tolerant(AssetExportKind.self, forKey: .exportKind) ?? .l1Rule
        scope = container.tolerant(String.self, forKey: .scope) ?? "project"
        projectName = container.tolerant(String.self, forKey: .projectName) ?? "未命名项目"
        projectCwd = container.tolerant(String.self, forKey: .projectCwd)
        featureKey = container.tolerant(String.self, forKey: .featureKey)
        categoryLabel = container.tolerant(String.self, forKey: .categoryLabel) ?? "经验提取"
        title = container.tolerant(String.self, forKey: .title) ?? ""
        draftContent = container.tolerant(String.self, forKey: .draftContent) ?? ""
        targetPath = container.tolerant(String.self, forKey: .targetPath) ?? ""
        displayTargetPath = container.tolerant(String.self, forKey: .displayTargetPath) ?? targetPath
        writeMode = container.tolerant(AssetWriteMode.self, forKey: .writeMode) ?? .append
        previewDiff = container.tolerant(String.self, forKey: .previewDiff) ?? ""
        canWrite = container.tolerant(Bool.self, forKey: .canWrite) ?? false
        targetOptions = container.tolerant([AssetTargetOption].self, forKey: .targetOptions)
        hitCount = container.tolerant(Int.self, forKey: .hitCount) ?? 1
        distinctSessionCount = container.tolerant(Int.self, forKey: .distinctSessionCount) ?? 1
        totalFollowupTokens = container.tolerant(Int.self, forKey: .totalFollowupTokens) ?? 0
        confidence = container.tolerant(Double.self, forKey: .confidence) ?? 0
        latestAt = container.tolerant(Double.self, forKey: .latestAt) ?? 0
        evidences = container.tolerant([AssetEvidenceSnippet].self, forKey: .evidences) ?? []
        sourceDigest = container.tolerant(String.self, forKey: .sourceDigest)
        aiReview = container.tolerant(AssetAiReview.self, forKey: .aiReview)
        shadowReplay = container.tolerant(AssetShadowReplaySummary.self, forKey: .shadowReplay)
        detectorId = container.tolerant(String.self, forKey: .detectorId)
        detectorLabel = container.tolerant(String.self, forKey: .detectorLabel)
        decisionTrace = container.lossyArray(GateDecisionStep.self, forKey: .decisionTrace)
        overBroadWarning = container.tolerant(String.self, forKey: .overBroadWarning)
        downgradedFromL3Reason = container.tolerant(String.self, forKey: .downgradedFromL3Reason)
        triggeredInLiveFlow = container.tolerant(Bool.self, forKey: .triggeredInLiveFlow) ?? false
        originModel = container.tolerant(String.self, forKey: .originModel)
        let rawDiff = previewDiff.isEmpty ? draftContent : previewDiff
        precomputedCleanedDiffLines = Self.computeCleanedDiffLines(from: rawDiff)
        precomputedL3HookLines = exportKind == .l3Hook
            ? Self.formatL3HookPreviewLines(previewDiff: previewDiff, draftContent: draftContent)
            : []
    }

    private static func replacing(_ regex: NSRegularExpression?, in text: String, with template: String) -> String {
        guard let regex else { return text }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: template)
    }

    private static func computeCleanedDiffLines(from raw: String) -> [String] {
        guard !raw.isEmpty else { return [] }
        var result: [String] = []
        for line in raw.components(separatedBy: .newlines) {
            guard line.contains("smartflow-asset:") else {
                result.append(line)
                continue
            }
            let withoutComment = replacing(smartflowCommentRegex, in: line, with: "")
            let stripped = replacing(trailingWhitespaceRegex, in: withoutComment, with: "")
            let remainderWithoutDiffMarker = replacing(diffMarkerRegex, in: stripped, with: "")
                .trimmingCharacters(in: .whitespaces)
            if !remainderWithoutDiffMarker.isEmpty {
                result.append(stripped)
            }
        }
        return result
    }

    public static func formatL3HookPreviewLines(previewDiff: String, draftContent: String) -> [String] {
        let humanKeywords = ["生效方式", "拦截规则", "作用范围", "会拦截"]
        if !previewDiff.isEmpty, humanKeywords.contains(where: { previewDiff.contains($0) }) {
            let cleaned = cleanHumanReadablePreviewDiffLines(previewDiff)
            if !cleaned.isEmpty {
                return cleaned
            }
        }
        return parseL3DraftContentToLines(draftContent)
    }

    private static func cleanHumanReadablePreviewDiffLines(_ raw: String) -> [String] {
        var result: [String] = []
        for line in raw.components(separatedBy: .newlines) {
            var current = line
            if current.contains("smartflow-asset:") {
                current = replacing(smartflowCommentRegex, in: current, with: "")
            }
            current = replacing(trailingWhitespaceRegex, in: current, with: "")
            if current.hasPrefix("+ ") {
                current = String(current.dropFirst(2))
            } else if current.hasPrefix("+") {
                current = String(current.dropFirst(1))
            }
            let trimmed = current.trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty {
                result.append(trimmed)
            }
        }
        return result
    }

    private static func parseL3DraftContentToLines(_ draftContent: String) -> [String] {
        guard let data = draftContent.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return []
        }

        if let kind = dict["kind"] as? String,
           let rule = dict["rule"] as? [String: Any] {
            let examples = dict["examples"] as? [String: Any]
            switch kind {
            case "codeRule":
                return formatCodeRuleLines(rule: rule, examples: examples)
            case "deliveryContract":
                return formatDeliveryContractLines(rule: rule, examples: examples)
            case "commandGuard":
                return formatCommandGuardLines(rule: rule, examples: examples)
            default:
                break
            }
        }

        return formatCommandGuardLines(
            rule: dict,
            examples: dict["examples"] as? [String: Any]
        )
    }

    private static func formatCommandGuardLines(rule: [String: Any], examples: [String: Any]?) -> [String] {
        guard let pattern = rule["pattern"] as? String,
              let action = rule["action"] as? String,
              !pattern.isEmpty else {
            return []
        }

        let reason = (rule["reason"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let readablePattern = humanReadableCommandPattern(pattern)
        let readableAction: String
        switch action.lowercased() {
        case "confirm":
            readableAction = "执行前在灵动岛弹窗确认（拒绝即拦截）"
        case "deny":
            readableAction = "执行前 0ms 直接拦截并打回"
        default:
            readableAction = action
        }

        var lines = [
            "生效方式：\(readableAction)",
            "作用范围：终端命令（\(readablePattern)）",
            "拦截规则：\(reason.isEmpty ? "命中敏感操作保护规则" : reason)",
        ]
        appendExampleLines(examples, to: &lines)
        return lines
    }

    private static func formatCodeRuleLines(rule: [String: Any], examples: [String: Any]?) -> [String] {
        let files = stringArray(rule["files"])
        let exclude = stringArray(rule["exclude"])
        let protectPath = (rule["protectPath"] as? Bool) == true
        let forbidPattern = (rule["forbidPattern"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let severity = (rule["severity"] as? String ?? "red").lowercased()
        let reason = (rule["reason"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let fixHint = (rule["fixHint"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        let effectText: String
        if protectPath {
            effectText = severity == "red"
                ? "修改受保护路径时自动拦截（高危阻断）"
                : "修改受保护路径时自动告警提醒"
        } else {
            effectText = severity == "red"
                ? "改码保存时自动静态扫描，命中即红灯拦截"
                : "改码保存时自动静态扫描，命中即告警提醒"
        }

        let scopeBase = files.isEmpty ? "当前项目源码" : files.joined(separator: ", ")
        let scopeText = exclude.isEmpty
            ? scopeBase
            : "\(scopeBase)（排除 \(exclude.joined(separator: ", "))）"

        let ruleText: String
        if !reason.isEmpty {
            ruleText = reason
        } else if protectPath {
            ruleText = "禁止未授权修改受保护文件"
        } else if !forbidPattern.isEmpty {
            ruleText = "禁止写入匹配模式：\(forbidPattern)"
        } else {
            ruleText = "命中代码红线规范"
        }

        var lines = [
            "生效方式：\(effectText)",
            "作用范围：\(scopeText)",
            "拦截规则：\(ruleText)",
        ]
        if !fixHint.isEmpty {
            lines.append("修复建议：\(fixHint)")
        }
        appendExampleLines(examples, to: &lines)
        return lines
    }

    private static func formatDeliveryContractLines(rule: [String: Any], examples: [String: Any]?) -> [String] {
        let whenModified = stringArray(rule["whenModified"])
        let exclude = stringArray(rule["exclude"])
        let requireVerify = stringArray(rule["requireVerify"])
        let label = (rule["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let verifyHint = (rule["verifyHint"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        let scopeBase = whenModified.isEmpty ? "涉及源码改动时" : whenModified.joined(separator: ", ")
        let scopeText = exclude.isEmpty
            ? scopeBase
            : "\(scopeBase)（排除 \(exclude.joined(separator: ", "))）"

        let reqText = requireVerify.joined(separator: " && ")
        let ruleText: String
        if !label.isEmpty && !reqText.isEmpty {
            ruleText = "\(label)（需通过：\(reqText)）"
        } else if !label.isEmpty {
            ruleText = label
        } else if !reqText.isEmpty {
            ruleText = "交付前须通过：\(reqText)"
        } else {
            ruleText = "交付前必须完成校验"
        }

        var lines = [
            "生效方式：改码交付前自动校验是否完成必跑验证",
            "作用范围：\(scopeText)",
            "拦截规则：\(ruleText)",
        ]
        appendExampleLines(examples, to: &lines)
        if stringArrayOrSingle(examples?["allowed"]).isEmpty, !verifyHint.isEmpty {
            lines.append("会放行：✅ \(verifyHint)")
        }
        return lines
    }

    private static func appendExampleLines(_ examples: [String: Any]?, to lines: inout [String]) {
        guard let examples else { return }
        for blocked in stringArrayOrSingle(examples["blocked"]) {
            let clean = blocked.hasPrefix("❌") ? blocked : "❌ \(blocked)"
            lines.append("会拦截：\(clean)")
        }
        for allowed in stringArrayOrSingle(examples["allowed"]) {
            let clean = allowed.hasPrefix("✅") ? allowed : "✅ \(allowed)"
            lines.append("会放行：\(clean)")
        }
    }

    private static func stringArray(_ value: Any?) -> [String] {
        guard let arr = value as? [Any] else { return [] }
        return arr.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private static func stringArrayOrSingle(_ value: Any?) -> [String] {
        if let single = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !single.isEmpty {
            return [single]
        }
        return stringArray(value)
    }

    private static func humanReadableCommandPattern(_ pattern: String) -> String {
        var cleaned = pattern
        cleaned = cleaned.replacingOccurrences(of: #"\\b"#, with: "")
        cleaned = cleaned.replacingOccurrences(of: #"\b"#, with: "")
        cleaned = cleaned.replacingOccurrences(of: #"\\s+"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\s+"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\\s*"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\s*"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\\s"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\s"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: "(?:", with: "(")
        cleaned = cleaned.replacingOccurrences(of: "|", with: " | ")
        let withoutAnchors = replacing(boundaryAnchorRegex, in: cleaned, with: "")
        let normalized = replacing(multiWhitespaceRegex, in: withoutAnchors, with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return normalized.isEmpty ? pattern : normalized
    }
}

public enum AssetDecisionAction: String, Codable, Sendable, Equatable {
    case promote
    case dismiss
    case archiveCovered = "archive_covered"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetDecisionAction(rawValue: raw) ?? .dismiss
    }
}

public struct AssetDecisionRequest: Codable, Sendable, Equatable {
    public let candidateId: String
    public let action: AssetDecisionAction
    public let targetOptionId: String?
    public let overrideDraft: AssetOverrideDraft?
    public let dismissReason: AssetDismissReason?

    private enum CodingKeys: String, CodingKey {
        case candidateId, action, targetOptionId, overrideDraft, dismissReason
    }

    public init(
        candidateId: String,
        action: AssetDecisionAction,
        targetOptionId: String? = nil,
        overrideDraft: AssetOverrideDraft? = nil,
        dismissReason: AssetDismissReason? = nil
    ) {
        self.candidateId = candidateId
        self.action = action
        self.targetOptionId = targetOptionId
        self.overrideDraft = overrideDraft
        self.dismissReason = dismissReason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        candidateId = container.tolerant(String.self, forKey: .candidateId) ?? ""
        action = container.tolerant(AssetDecisionAction.self, forKey: .action) ?? .dismiss
        targetOptionId = container.tolerant(String.self, forKey: .targetOptionId)
        overrideDraft = container.tolerant(AssetOverrideDraft.self, forKey: .overrideDraft)
        dismissReason = container.tolerant(AssetDismissReason.self, forKey: .dismissReason)
    }
}

public struct AssetDecisionResult: Codable, Sendable, Equatable {
    public let candidateId: String
    public let action: AssetDecisionAction
    public let ok: Bool
    public let targetPath: String?
    public let message: String

    private enum CodingKeys: String, CodingKey {
        case candidateId, action, ok, targetPath, message
    }

    public init(
        candidateId: String,
        action: AssetDecisionAction,
        ok: Bool,
        targetPath: String? = nil,
        message: String
    ) {
        self.candidateId = candidateId
        self.action = action
        self.ok = ok
        self.targetPath = targetPath
        self.message = message
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        candidateId = container.tolerant(String.self, forKey: .candidateId) ?? ""
        action = container.tolerant(AssetDecisionAction.self, forKey: .action) ?? .dismiss
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        targetPath = container.tolerant(String.self, forKey: .targetPath)
        message = container.tolerant(String.self, forKey: .message) ?? ""
    }
}

// ============================================================================
// Distillation v2 Models (5-Atom Kernel Policy, Trace, Migration & Live Prompts)
// ============================================================================

public struct DistillPolicyPatch: Codable, Sendable, Equatable {
    public let engineVersion: Int?
    public let strictness: String?
    public let enabledDetectors: [String: Bool]?
    public let liveStripEnabled: Bool?
    public let idleSemanticBudgetPerDay: Int?
    public let autoDeliveryContractsEnabled: Bool?
    public let autoL2ScriptsEnabled: Bool?

    public init(
        engineVersion: Int? = nil,
        strictness: String? = nil,
        enabledDetectors: [String: Bool]? = nil,
        liveStripEnabled: Bool? = nil,
        idleSemanticBudgetPerDay: Int? = nil,
        autoDeliveryContractsEnabled: Bool? = nil,
        autoL2ScriptsEnabled: Bool? = nil
    ) {
        self.engineVersion = engineVersion
        self.strictness = strictness
        self.enabledDetectors = enabledDetectors
        self.liveStripEnabled = liveStripEnabled
        self.idleSemanticBudgetPerDay = idleSemanticBudgetPerDay
        self.autoDeliveryContractsEnabled = autoDeliveryContractsEnabled
        self.autoL2ScriptsEnabled = autoL2ScriptsEnabled
    }
}

public struct DistillPolicyConfig: Codable, Sendable, Equatable {
    public static let allDetectorIds: [String] = [
        "approval_reject_exact",
        "wave_rollback_context",
        "real_env_trap",
        "l1_violation_upgrade",
        "semantic_correction",
        "workflow_skill",
    ]

    public static let defaultEnabledDetectors: [String: Bool] = [
        "approval_reject_exact": true,
        "wave_rollback_context": true,
        "real_env_trap": true,
        "l1_violation_upgrade": true,
        "semantic_correction": true,
        "workflow_skill": false,
    ]

    public static let `default` = DistillPolicyConfig()

    public let engineVersion: Int
    public let strictness: String
    public let enabledDetectors: [String: Bool]
    public let liveStripEnabled: Bool
    public let idleSemanticBudgetPerDay: Int
    public let autoDeliveryContractsEnabled: Bool
    public let autoL2ScriptsEnabled: Bool

    private enum CodingKeys: String, CodingKey {
        case engineVersion, strictness, enabledDetectors
        case liveStripEnabled, idleSemanticBudgetPerDay
        case autoDeliveryContractsEnabled, autoL2ScriptsEnabled
    }

    public init(
        engineVersion: Int = 2,
        strictness: String = "strict",
        enabledDetectors: [String: Bool] = DistillPolicyConfig.defaultEnabledDetectors,
        liveStripEnabled: Bool = true,
        idleSemanticBudgetPerDay: Int = 15,
        autoDeliveryContractsEnabled: Bool = false,
        autoL2ScriptsEnabled: Bool = false
    ) {
        self.engineVersion = engineVersion
        self.strictness = strictness
        self.enabledDetectors = Self.defaultEnabledDetectors.merging(enabledDetectors) { _, new in new }
        self.liveStripEnabled = liveStripEnabled
        self.idleSemanticBudgetPerDay = max(0, idleSemanticBudgetPerDay)
        self.autoDeliveryContractsEnabled = autoDeliveryContractsEnabled
        self.autoL2ScriptsEnabled = autoL2ScriptsEnabled
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        engineVersion = container.tolerant(Int.self, forKey: .engineVersion) ?? 2
        strictness = container.tolerant(String.self, forKey: .strictness) ?? "strict"
        let decodedDetectors = container.tolerant([String: Bool].self, forKey: .enabledDetectors) ?? [:]
        let decodedAutoL2Scripts = container.tolerant(Bool.self, forKey: .autoL2ScriptsEnabled) ?? false
        var merged = Self.defaultEnabledDetectors.merging(decodedDetectors) { _, new in new }
        if decodedDetectors["workflow_skill"] == nil {
            merged["workflow_skill"] = decodedAutoL2Scripts
        }
        enabledDetectors = merged
        liveStripEnabled = container.tolerant(Bool.self, forKey: .liveStripEnabled) ?? true
        idleSemanticBudgetPerDay = max(0, container.tolerant(Int.self, forKey: .idleSemanticBudgetPerDay) ?? 15)
        autoDeliveryContractsEnabled = container.tolerant(Bool.self, forKey: .autoDeliveryContractsEnabled) ?? false
        autoL2ScriptsEnabled = decodedAutoL2Scripts
    }

    public func isDetectorEnabled(_ id: String) -> Bool {
        if id == "workflow_skill" {
            return enabledDetectors[id] ?? autoL2ScriptsEnabled
        }
        return enabledDetectors[id] ?? true
    }

    public func applying(_ patch: DistillPolicyPatch) -> DistillPolicyConfig {
        let mergedDetectors: [String: Bool]
        if let patchDetectors = patch.enabledDetectors {
            mergedDetectors = enabledDetectors.merging(patchDetectors) { _, new in new }
        } else {
            mergedDetectors = enabledDetectors
        }
        return DistillPolicyConfig(
            engineVersion: patch.engineVersion ?? engineVersion,
            strictness: patch.strictness ?? strictness,
            enabledDetectors: mergedDetectors,
            liveStripEnabled: patch.liveStripEnabled ?? liveStripEnabled,
            idleSemanticBudgetPerDay: patch.idleSemanticBudgetPerDay ?? idleSemanticBudgetPerDay,
            autoDeliveryContractsEnabled: patch.autoDeliveryContractsEnabled ?? autoDeliveryContractsEnabled,
            autoL2ScriptsEnabled: patch.autoL2ScriptsEnabled ?? autoL2ScriptsEnabled
        )
    }
}

public struct RejectedAtomRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { atomId }

    public let atomId: String
    public let detectorId: String
    public let fingerprint: String
    public let projectName: String
    public let title: String
    public let summary: String
    public let filteredReasonCode: String
    public let filteredReason: String
    public let trace: [GateDecisionStep]
    public let migratedFromLegacy: Bool
    public let latestAt: Double

    private enum CodingKeys: String, CodingKey {
        case atomId, detectorId, fingerprint, projectName, title, summary
        case filteredReasonCode, filteredReason, trace, migratedFromLegacy, latestAt
    }

    public init(
        atomId: String,
        detectorId: String = "",
        fingerprint: String,
        projectName: String = "",
        title: String,
        summary: String = "",
        filteredReasonCode: String = "",
        filteredReason: String = "",
        trace: [GateDecisionStep] = [],
        migratedFromLegacy: Bool = false,
        latestAt: Double = 0
    ) {
        self.atomId = atomId
        self.detectorId = detectorId
        self.fingerprint = fingerprint
        self.projectName = projectName
        self.title = title
        self.summary = summary
        self.filteredReasonCode = filteredReasonCode
        self.filteredReason = filteredReason
        self.trace = trace
        self.migratedFromLegacy = migratedFromLegacy
        self.latestAt = latestAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        atomId = container.tolerant(String.self, forKey: .atomId) ?? UUID().uuidString
        detectorId = container.tolerant(String.self, forKey: .detectorId) ?? ""
        fingerprint = container.tolerant(String.self, forKey: .fingerprint) ?? atomId
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        title = container.tolerant(String.self, forKey: .title) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        filteredReasonCode = container.tolerant(String.self, forKey: .filteredReasonCode) ?? ""
        filteredReason = container.tolerant(String.self, forKey: .filteredReason) ?? ""
        trace = container.lossyArray(GateDecisionStep.self, forKey: .trace)
        migratedFromLegacy = container.tolerant(Bool.self, forKey: .migratedFromLegacy) ?? false
        latestAt = container.tolerant(Double.self, forKey: .latestAt) ?? 0
    }
}

public struct UpgradeMigrationNotice: Codable, Sendable, Equatable {
    public let fromEngineVersion: Int
    public let toEngineVersion: Int
    public let preservedActiveAssetCount: Int
    public let filteredLegacyCandidateCount: Int
    public let message: String

    private enum CodingKeys: String, CodingKey {
        case fromEngineVersion, toEngineVersion
        case preservedActiveAssetCount, filteredLegacyCandidateCount, message
    }

    public init(
        fromEngineVersion: Int = 1,
        toEngineVersion: Int = 2,
        preservedActiveAssetCount: Int = 0,
        filteredLegacyCandidateCount: Int = 0,
        message: String = ""
    ) {
        self.fromEngineVersion = fromEngineVersion
        self.toEngineVersion = toEngineVersion
        self.preservedActiveAssetCount = preservedActiveAssetCount
        self.filteredLegacyCandidateCount = filteredLegacyCandidateCount
        self.message = message
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        fromEngineVersion = container.tolerant(Int.self, forKey: .fromEngineVersion) ?? 1
        toEngineVersion = container.tolerant(Int.self, forKey: .toEngineVersion) ?? 2
        preservedActiveAssetCount = container.tolerant(Int.self, forKey: .preservedActiveAssetCount) ?? 0
        filteredLegacyCandidateCount = container.tolerant(Int.self, forKey: .filteredLegacyCandidateCount) ?? 0
        message = container.tolerant(String.self, forKey: .message) ?? ""
    }
}

public struct LegacyAssetAuditFinding: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(assetId)::\(code)" }

    public let assetId: String
    public let title: String
    public let targetLayer: String
    public let severity: String
    public let code: String
    public let reason: String
    public let suggestedAction: String
    public let suggestedNarrowPattern: String?

    private enum CodingKeys: String, CodingKey {
        case assetId, title, targetLayer, severity, code
        case reason, suggestedAction, suggestedNarrowPattern
    }

    public init(
        assetId: String,
        title: String = "",
        targetLayer: String = "L1",
        severity: String = "info",
        code: String,
        reason: String = "",
        suggestedAction: String = "keep",
        suggestedNarrowPattern: String? = nil
    ) {
        self.assetId = assetId
        self.title = title
        self.targetLayer = targetLayer
        self.severity = severity
        self.code = code
        self.reason = reason
        self.suggestedAction = suggestedAction
        self.suggestedNarrowPattern = suggestedNarrowPattern
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        assetId = container.tolerant(String.self, forKey: .assetId) ?? ""
        title = container.tolerant(String.self, forKey: .title) ?? ""
        targetLayer = container.tolerant(String.self, forKey: .targetLayer) ?? "L1"
        severity = container.tolerant(String.self, forKey: .severity) ?? "info"
        code = container.tolerant(String.self, forKey: .code) ?? ""
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
        suggestedAction = container.tolerant(String.self, forKey: .suggestedAction) ?? "keep"
        suggestedNarrowPattern = container.tolerant(String.self, forKey: .suggestedNarrowPattern)
    }
}

public struct DistillIdleBudgetStatus: Codable, Sendable, Equatable {
    public let usedToday: Int
    public let dailyLimit: Int
    public let dateKey: String
    public let hasLlmConfigured: Bool
    public let pendingSemanticCount: Int?
    public let lastRunModel: String?
    public let manualDefaultMigratedNotice: Bool?

    private enum CodingKeys: String, CodingKey {
        case usedToday, dailyLimit, dateKey, hasLlmConfigured
        case pendingSemanticCount, lastRunModel, manualDefaultMigratedNotice
    }

    public init(
        usedToday: Int = 0,
        dailyLimit: Int = 0,
        dateKey: String = "",
        hasLlmConfigured: Bool = false,
        pendingSemanticCount: Int? = nil,
        lastRunModel: String? = nil,
        manualDefaultMigratedNotice: Bool? = nil
    ) {
        self.usedToday = usedToday
        self.dailyLimit = dailyLimit
        self.dateKey = dateKey
        self.hasLlmConfigured = hasLlmConfigured
        self.pendingSemanticCount = pendingSemanticCount
        self.lastRunModel = lastRunModel
        self.manualDefaultMigratedNotice = manualDefaultMigratedNotice
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        usedToday = container.tolerant(Int.self, forKey: .usedToday) ?? 0
        dailyLimit = container.tolerant(Int.self, forKey: .dailyLimit) ?? 0
        dateKey = container.tolerant(String.self, forKey: .dateKey) ?? ""
        hasLlmConfigured = container.tolerant(Bool.self, forKey: .hasLlmConfigured) ?? false
        pendingSemanticCount = container.tolerant(Int.self, forKey: .pendingSemanticCount)
        lastRunModel = container.tolerant(String.self, forKey: .lastRunModel)
        manualDefaultMigratedNotice = container.tolerant(Bool.self, forKey: .manualDefaultMigratedNotice)
    }
}

public struct LiveDistillPromptDraft: Codable, Sendable, Equatable {
    public let title: String
    public let fingerprint: String
    public let targetLayer: String
    public let scope: String
    public let projectKey: String?
    public let projectName: String
    public let draftContent: String

    private enum CodingKeys: String, CodingKey {
        case title, fingerprint, targetLayer, scope, projectKey, projectName, draftContent
    }

    public init(
        title: String = "",
        fingerprint: String = "",
        targetLayer: String = "L1",
        scope: String = "project",
        projectKey: String? = nil,
        projectName: String = "",
        draftContent: String = ""
    ) {
        self.title = title
        self.fingerprint = fingerprint
        self.targetLayer = targetLayer
        self.scope = scope
        self.projectKey = projectKey
        self.projectName = projectName
        self.draftContent = draftContent
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        title = container.tolerant(String.self, forKey: .title) ?? ""
        fingerprint = container.tolerant(String.self, forKey: .fingerprint) ?? ""
        targetLayer = container.tolerant(String.self, forKey: .targetLayer) ?? "L1"
        scope = container.tolerant(String.self, forKey: .scope) ?? "project"
        projectKey = container.tolerant(String.self, forKey: .projectKey)
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        draftContent = container.tolerant(String.self, forKey: .draftContent) ?? ""
    }
}

public struct LiveDistillPrompt: Codable, Sendable, Equatable, Identifiable {
    public var id: String { promptId }

    public let promptId: String
    public let atomId: String
    public let detectorId: String
    public let projectName: String
    public let targetLayer: String
    public let headline: String
    public let actionLabel: String
    public let createdAt: Double
    public let draftTitle: String?
    public let draftFingerprint: String?
    public let draftScope: String?
    public let draftProjectKey: String?
    public let draft: LiveDistillPromptDraft?

    private enum CodingKeys: String, CodingKey {
        case promptId, atomId, detectorId, projectName, targetLayer
        case headline, actionLabel, createdAt
        case draftTitle, draftFingerprint, draftScope, draftProjectKey, draft
    }

    public init(
        promptId: String,
        atomId: String = "",
        detectorId: String = "",
        projectName: String = "",
        targetLayer: String = "L1",
        headline: String = "",
        actionLabel: String = "",
        createdAt: Double = 0,
        draftTitle: String? = nil,
        draftFingerprint: String? = nil,
        draftScope: String? = nil,
        draftProjectKey: String? = nil,
        draft: LiveDistillPromptDraft? = nil
    ) {
        self.promptId = promptId
        self.atomId = atomId
        self.detectorId = detectorId
        self.projectName = projectName.isEmpty ? (draft?.projectName ?? "") : projectName
        self.targetLayer = targetLayer
        self.headline = headline
        self.actionLabel = actionLabel
        self.createdAt = createdAt
        self.draftTitle = draftTitle ?? draft?.title
        self.draftFingerprint = draftFingerprint ?? draft?.fingerprint
        self.draftScope = draftScope ?? draft?.scope
        self.draftProjectKey = draftProjectKey ?? draft?.projectKey
        self.draft = draft
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedDraft = container.tolerant(LiveDistillPromptDraft.self, forKey: .draft)
        promptId = container.tolerant(String.self, forKey: .promptId) ?? UUID().uuidString
        atomId = container.tolerant(String.self, forKey: .atomId) ?? ""
        detectorId = container.tolerant(String.self, forKey: .detectorId) ?? ""
        let rawProjectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        projectName = rawProjectName.isEmpty ? (decodedDraft?.projectName ?? "") : rawProjectName
        targetLayer = container.tolerant(String.self, forKey: .targetLayer) ?? (decodedDraft?.targetLayer ?? "L1")
        headline = container.tolerant(String.self, forKey: .headline) ?? ""
        actionLabel = container.tolerant(String.self, forKey: .actionLabel) ?? ""
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
        draftTitle = container.tolerant(String.self, forKey: .draftTitle) ?? decodedDraft?.title
        draftFingerprint = container.tolerant(String.self, forKey: .draftFingerprint) ?? decodedDraft?.fingerprint
        draftScope = container.tolerant(String.self, forKey: .draftScope) ?? decodedDraft?.scope
        draftProjectKey = container.tolerant(String.self, forKey: .draftProjectKey) ?? decodedDraft?.projectKey
        draft = decodedDraft
    }
}

// ============================================================================
// Distillation v2 Observability & Audit Models
// ============================================================================

public enum DistilledRuleObservabilityStatus: String, Codable, Equatable, Sendable, CaseIterable {
    case effective
    case observing
    case noisy
    case violated
    case unnecessary

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = DistilledRuleObservabilityStatus(rawValue: raw) ?? .observing
    }
}

public enum DistilledRuleKind: String, Codable, Equatable, Sendable {
    case hardGuard = "hard_guard"
    case softRule = "soft_rule"
    case script = "script"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = DistilledRuleKind(rawValue: raw) ?? .softRule
    }
}

public enum DistilledRuleRecommendation: String, Codable, Equatable, Sendable {
    case keep
    case narrow
    case upgradeToL3 = "upgrade_to_l3"
    case downgradeToL1 = "downgrade_to_l1"
    case disable

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = DistilledRuleRecommendation(rawValue: raw) ?? .keep
    }

    public var displayLabel: String {
        switch self {
        case .keep: return "继续保留"
        case .narrow: return "建议收窄"
        case .upgradeToL3: return "建议转为拦截规则"
        case .downgradeToL1: return "建议停用归档"
        case .disable: return "建议停用归档"
        }
    }
}

public enum DistilledAuditOutcome: String, Codable, Equatable, Sendable {
    case blocked
    case confirmed
    case overrideAllow = "override_allow"
    case warned
    case ruleRead = "rule_read"
    case ruleViolated = "rule_violated"
    case skillBypass = "skill_bypass"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = DistilledAuditOutcome(rawValue: raw) ?? .warned
    }
}

public enum DistillSkillEvolutionAction: String, Codable, Sendable, Equatable {
    case escalateL3Gate = "escalate_l3_gate"
    case revokeL3Gate = "revoke_l3_gate"
    /// Deprecated in Phase 2 UI: retained for IPC protocol backward-compatibility.
    case downgradeL1Rule = "downgrade_l1_rule"
}

public struct DistilledActiveRuleItem: Codable, Equatable, Identifiable, Sendable {
    public var id: String { assetId }

    /// 是否属于支持项目/全局作用域迁移的硬拦截或规矩类型（排除技能脚本）。
    public var supportsScopeMigration: Bool {
        let normalizedLevel = level.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalizedLevel == "L2_SKILL" || normalizedLevel == "L2" || ruleKind == .script {
            return false
        }
        return normalizedLevel == "L3_HOOK"
            || normalizedLevel == "L1_RULE"
            || ruleKind == .hardGuard
            || ruleKind == .softRule
    }

    public let assetId: String
    public let title: String
    public let ruleKind: DistilledRuleKind
    public let level: String
    public let scope: String
    public let projectName: String
    public let projectKey: String?
    public let originProjectKey: String?
    public let adoptedAt: Double
    public let activeDays: Int
    public let targetPaths: [String]
    public let ruleIds: [String]
    public let contentPreview: String
    public let pattern: String?
    public let guardAction: String?
    public let status: DistilledRuleObservabilityStatus
    public let statusLabel: String
    public let verdictReason: String
    public let recommendation: DistilledRuleRecommendation
    public let recommendationLabel: String
    public let totalHits: Int
    public let denyCount: Int
    public let confirmCount: Int
    public let overrideAllowCount: Int
    public let warnCount: Int
    public let precisionRate: Double?
    public let beforeRecurrenceCount: Int?
    public let afterRecurrenceCount: Int?
    public let violationCount: Int
    public let handbookReadCount: Int
    public let fileHintCount: Int
    public let observedSessions: Int
    public let lastHitAt: Double?
    public let skillSlug: String?
    public let fileScopes: [String]
    public let deliveryGateEnabled: Bool
    public let deliveryGateEligible: Bool
    public let bypassCount: Int
    public let gateBlockCount: Int

    private enum CodingKeys: String, CodingKey {
        case assetId, title, ruleKind, level, scope, projectName, projectKey, originProjectKey
        case adoptedAt, activeDays, targetPaths, ruleIds, contentPreview, pattern, guardAction
        case status, statusLabel, verdictReason, recommendation, recommendationLabel
        case totalHits, denyCount, confirmCount, overrideAllowCount, warnCount
        case precisionRate, beforeRecurrenceCount, afterRecurrenceCount
        case violationCount, handbookReadCount, fileHintCount, observedSessions, lastHitAt
        case skillSlug, fileScopes, deliveryGateEnabled, deliveryGateEligible, bypassCount, gateBlockCount
    }

    public init(
        assetId: String,
        title: String = "",
        ruleKind: DistilledRuleKind = .softRule,
        level: String = "L1",
        scope: String = "project",
        projectName: String = "",
        projectKey: String? = nil,
        adoptedAt: Double = 0,
        activeDays: Int = 0,
        targetPaths: [String] = [],
        ruleIds: [String] = [],
        contentPreview: String = "",
        pattern: String? = nil,
        guardAction: String? = nil,
        status: DistilledRuleObservabilityStatus = .observing,
        statusLabel: String = "",
        verdictReason: String = "",
        recommendation: DistilledRuleRecommendation = .keep,
        recommendationLabel: String = "",
        totalHits: Int = 0,
        denyCount: Int = 0,
        confirmCount: Int = 0,
        overrideAllowCount: Int = 0,
        warnCount: Int = 0,
        precisionRate: Double? = nil,
        beforeRecurrenceCount: Int? = nil,
        afterRecurrenceCount: Int? = nil,
        violationCount: Int = 0,
        handbookReadCount: Int = 0,
        observedSessions: Int = 0,
        lastHitAt: Double? = nil,
        skillSlug: String? = nil,
        fileScopes: [String] = [],
        deliveryGateEnabled: Bool = false,
        deliveryGateEligible: Bool = true,
        bypassCount: Int = 0,
        gateBlockCount: Int = 0,
        fileHintCount: Int = 0,
        originProjectKey: String? = nil
    ) {
        self.assetId = assetId
        self.title = title
        self.ruleKind = ruleKind
        self.level = level
        self.scope = scope
        self.projectName = projectName
        self.projectKey = projectKey
        self.adoptedAt = adoptedAt
        self.activeDays = activeDays
        self.targetPaths = targetPaths
        self.ruleIds = ruleIds
        self.contentPreview = contentPreview
        self.pattern = pattern
        self.guardAction = guardAction
        self.status = status
        self.statusLabel = statusLabel
        self.verdictReason = verdictReason
        self.recommendation = recommendation
        self.recommendationLabel = recommendationLabel
        self.totalHits = totalHits
        self.denyCount = denyCount
        self.confirmCount = confirmCount
        self.overrideAllowCount = overrideAllowCount
        self.warnCount = warnCount
        self.precisionRate = precisionRate
        self.beforeRecurrenceCount = beforeRecurrenceCount
        self.afterRecurrenceCount = afterRecurrenceCount
        self.violationCount = violationCount
        self.handbookReadCount = handbookReadCount
        self.observedSessions = observedSessions
        self.lastHitAt = lastHitAt
        self.skillSlug = skillSlug
        self.fileScopes = fileScopes
        self.deliveryGateEnabled = deliveryGateEnabled
        self.deliveryGateEligible = deliveryGateEligible
        self.bypassCount = bypassCount
        self.gateBlockCount = gateBlockCount
        self.fileHintCount = fileHintCount
        self.originProjectKey = originProjectKey
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        assetId = container.tolerant(String.self, forKey: .assetId) ?? UUID().uuidString
        title = container.tolerant(String.self, forKey: .title) ?? ""
        ruleKind = container.tolerant(DistilledRuleKind.self, forKey: .ruleKind) ?? .softRule
        level = container.tolerant(String.self, forKey: .level) ?? "L1"
        scope = container.tolerant(String.self, forKey: .scope) ?? "project"
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        projectKey = container.tolerant(String.self, forKey: .projectKey)
        originProjectKey = container.tolerant(String.self, forKey: .originProjectKey)
        adoptedAt = container.tolerant(Double.self, forKey: .adoptedAt) ?? 0
        activeDays = container.tolerant(Int.self, forKey: .activeDays) ?? 0
        targetPaths = container.tolerant([String].self, forKey: .targetPaths) ?? []
        ruleIds = container.tolerant([String].self, forKey: .ruleIds) ?? []
        contentPreview = container.tolerant(String.self, forKey: .contentPreview) ?? ""
        pattern = container.tolerant(String.self, forKey: .pattern)
        guardAction = container.tolerant(String.self, forKey: .guardAction)
        status = container.tolerant(DistilledRuleObservabilityStatus.self, forKey: .status) ?? .observing
        statusLabel = container.tolerant(String.self, forKey: .statusLabel) ?? ""
        verdictReason = container.tolerant(String.self, forKey: .verdictReason) ?? ""
        recommendation = container.tolerant(DistilledRuleRecommendation.self, forKey: .recommendation) ?? .keep
        recommendationLabel = container.tolerant(String.self, forKey: .recommendationLabel) ?? ""
        totalHits = container.tolerant(Int.self, forKey: .totalHits) ?? 0
        denyCount = container.tolerant(Int.self, forKey: .denyCount) ?? 0
        confirmCount = container.tolerant(Int.self, forKey: .confirmCount) ?? 0
        overrideAllowCount = container.tolerant(Int.self, forKey: .overrideAllowCount) ?? 0
        warnCount = container.tolerant(Int.self, forKey: .warnCount) ?? 0
        precisionRate = container.tolerant(Double.self, forKey: .precisionRate)
        beforeRecurrenceCount = container.tolerant(Int.self, forKey: .beforeRecurrenceCount)
        afterRecurrenceCount = container.tolerant(Int.self, forKey: .afterRecurrenceCount)
        violationCount = container.tolerant(Int.self, forKey: .violationCount) ?? 0
        handbookReadCount = container.tolerant(Int.self, forKey: .handbookReadCount) ?? 0
        fileHintCount = container.tolerant(Int.self, forKey: .fileHintCount) ?? 0
        observedSessions = container.tolerant(Int.self, forKey: .observedSessions) ?? 0
        lastHitAt = container.tolerant(Double.self, forKey: .lastHitAt)
        skillSlug = container.tolerant(String.self, forKey: .skillSlug)
        fileScopes = container.tolerant([String].self, forKey: .fileScopes) ?? []
        deliveryGateEnabled = container.tolerant(Bool.self, forKey: .deliveryGateEnabled) ?? false
        deliveryGateEligible = container.tolerant(Bool.self, forKey: .deliveryGateEligible) ?? true
        bypassCount = container.tolerant(Int.self, forKey: .bypassCount) ?? 0
        gateBlockCount = container.tolerant(Int.self, forKey: .gateBlockCount) ?? 0
    }
}

public struct DistilledRuleAuditRecord: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let ts: Double
    public let assetId: String?
    public let ruleId: String?
    public let ruleTitle: String
    public let ruleKind: DistilledRuleKind
    public let outcome: DistilledAuditOutcome
    public let agentType: String
    public let projectName: String
    public let toolName: String?
    public let target: String?
    public let detail: String?

    private enum CodingKeys: String, CodingKey {
        case id, ts, assetId, ruleId, ruleTitle, ruleKind
        case outcome, agentType, projectName, toolName, target, detail
    }

    public init(
        id: String = UUID().uuidString,
        ts: Double = 0,
        assetId: String? = nil,
        ruleId: String? = nil,
        ruleTitle: String = "",
        ruleKind: DistilledRuleKind = .softRule,
        outcome: DistilledAuditOutcome = .warned,
        agentType: String = "",
        projectName: String = "",
        toolName: String? = nil,
        target: String? = nil,
        detail: String? = nil
    ) {
        self.id = id
        self.ts = ts
        self.assetId = assetId
        self.ruleId = ruleId
        self.ruleTitle = ruleTitle
        self.ruleKind = ruleKind
        self.outcome = outcome
        self.agentType = agentType
        self.projectName = projectName
        self.toolName = toolName
        self.target = target
        self.detail = detail
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        ts = container.tolerant(Double.self, forKey: .ts) ?? 0
        assetId = container.tolerant(String.self, forKey: .assetId)
        ruleId = container.tolerant(String.self, forKey: .ruleId)
        ruleTitle = container.tolerant(String.self, forKey: .ruleTitle) ?? ""
        ruleKind = container.tolerant(DistilledRuleKind.self, forKey: .ruleKind) ?? .softRule
        outcome = container.tolerant(DistilledAuditOutcome.self, forKey: .outcome) ?? .warned
        agentType = container.tolerant(String.self, forKey: .agentType) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        toolName = container.tolerant(String.self, forKey: .toolName)
        target = container.tolerant(String.self, forKey: .target)
        detail = container.tolerant(String.self, forKey: .detail)
    }
}

public struct DistilledObservabilitySummary: Codable, Equatable, Sendable {
    public let totalActive: Int
    public let hitRuleCount: Int
    public let effectiveCount: Int
    public let attentionCount: Int
    public let unnecessaryCount: Int
    public let totalAuditEvents30d: Int

    private enum CodingKeys: String, CodingKey {
        case totalActive, hitRuleCount, effectiveCount
        case attentionCount, unnecessaryCount, totalAuditEvents30d
    }

    public init(
        totalActive: Int = 0,
        hitRuleCount: Int = 0,
        effectiveCount: Int = 0,
        attentionCount: Int = 0,
        unnecessaryCount: Int = 0,
        totalAuditEvents30d: Int = 0
    ) {
        self.totalActive = totalActive
        self.hitRuleCount = hitRuleCount
        self.effectiveCount = effectiveCount
        self.attentionCount = attentionCount
        self.unnecessaryCount = unnecessaryCount
        self.totalAuditEvents30d = totalAuditEvents30d
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalActive = container.tolerant(Int.self, forKey: .totalActive) ?? 0
        hitRuleCount = container.tolerant(Int.self, forKey: .hitRuleCount) ?? 0
        effectiveCount = container.tolerant(Int.self, forKey: .effectiveCount) ?? 0
        attentionCount = container.tolerant(Int.self, forKey: .attentionCount) ?? 0
        unnecessaryCount = container.tolerant(Int.self, forKey: .unnecessaryCount) ?? 0
        totalAuditEvents30d = container.tolerant(Int.self, forKey: .totalAuditEvents30d) ?? 0
    }
}

public struct DistilledObservabilitySnapshot: Codable, Equatable, Sendable {
    public let generatedAt: Double
    public let summary: DistilledObservabilitySummary
    public let activeRules: [DistilledActiveRuleItem]
    public let auditRecords: [DistilledRuleAuditRecord]

    private enum CodingKeys: String, CodingKey {
        case generatedAt, summary, activeRules, auditRecords
    }

    public init(
        generatedAt: Double = 0,
        summary: DistilledObservabilitySummary = DistilledObservabilitySummary(),
        activeRules: [DistilledActiveRuleItem] = [],
        auditRecords: [DistilledRuleAuditRecord] = []
    ) {
        self.generatedAt = generatedAt
        self.summary = summary
        self.activeRules = activeRules
        self.auditRecords = auditRecords
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        summary = container.tolerant(DistilledObservabilitySummary.self, forKey: .summary) ?? DistilledObservabilitySummary()
        activeRules = container.lossyArray(DistilledActiveRuleItem.self, forKey: .activeRules)
        auditRecords = container.lossyArray(DistilledRuleAuditRecord.self, forKey: .auditRecords)
    }
}

// ============================================================================
// Managed Agent Sources & Runtime Controls (v1.0: Pi / AGY / Claude / Codex)
// ============================================================================

public enum ManagedAgentSourceId: String, Codable, Sendable, Equatable, CaseIterable {
    case pi
    case antigravity
    case claudeCode = "claude-code"
    case codex
    case workbuddy
    case dsh
    case copilot
}

public struct AgentSourceUsage: Codable, Sendable, Equatable {
    public let trackedSessions: Int
    public let totalTurns: Int
    public let totalActions: Int
    public let totalTokens: Int
    public let outputTokens: Int
    public let lastActivityAt: Double?
    public let latestModel: String?

    public init(
        trackedSessions: Int = 0,
        totalTurns: Int = 0,
        totalActions: Int = 0,
        totalTokens: Int = 0,
        outputTokens: Int = 0,
        lastActivityAt: Double? = nil,
        latestModel: String? = nil
    ) {
        self.trackedSessions = trackedSessions
        self.totalTurns = totalTurns
        self.totalActions = totalActions
        self.totalTokens = totalTokens
        self.outputTokens = outputTokens
        self.lastActivityAt = lastActivityAt
        self.latestModel = latestModel
    }

    private enum CodingKeys: String, CodingKey {
        case trackedSessions, totalTurns, totalActions, totalTokens, outputTokens
        case lastActivityAt, latestModel
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        trackedSessions = container.tolerant(Int.self, forKey: .trackedSessions) ?? 0
        totalTurns = container.tolerant(Int.self, forKey: .totalTurns) ?? 0
        totalActions = container.tolerant(Int.self, forKey: .totalActions) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens) ?? 0
        outputTokens = container.tolerant(Int.self, forKey: .outputTokens) ?? 0
        lastActivityAt = container.tolerant(Double.self, forKey: .lastActivityAt)
        latestModel = container.tolerant(String.self, forKey: .latestModel)
    }
}

public struct ThirdPartyHookMatchEntry: Codable, Sendable, Equatable, Identifiable {
    public let eventName: String
    public let providerKey: String?
    public let jsonPath: String
    public let matcher: String?
    public let command: String
    public let line: Int?
    public let endLine: Int?
    public let snippet: String
    public let missingPath: String?

    public var id: String { "\(jsonPath)::\(command)" }

    public init(
        eventName: String,
        providerKey: String? = nil,
        jsonPath: String,
        matcher: String? = nil,
        command: String,
        line: Int? = nil,
        endLine: Int? = nil,
        snippet: String,
        missingPath: String? = nil
    ) {
        self.eventName = eventName
        self.providerKey = providerKey
        self.jsonPath = jsonPath
        self.matcher = matcher
        self.command = command
        self.line = line
        self.endLine = endLine
        self.snippet = snippet
        self.missingPath = missingPath
    }

    private enum CodingKeys: String, CodingKey {
        case eventName, providerKey, jsonPath, matcher, command, line, endLine, snippet, missingPath
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        eventName = container.tolerant(String.self, forKey: .eventName) ?? ""
        providerKey = container.tolerant(String.self, forKey: .providerKey)
        jsonPath = container.tolerant(String.self, forKey: .jsonPath) ?? ""
        matcher = container.tolerant(String.self, forKey: .matcher)
        command = container.tolerant(String.self, forKey: .command) ?? ""
        line = container.tolerant(Int.self, forKey: .line)
        endLine = container.tolerant(Int.self, forKey: .endLine)
        snippet = container.tolerant(String.self, forKey: .snippet) ?? ""
        missingPath = container.tolerant(String.self, forKey: .missingPath)
    }
}

public struct ThirdPartyHookIssue: Codable, Sendable, Equatable, Identifiable {
    public let kind: String
    public let name: String
    public let missingPath: String?
    public let events: [String]?
    public let message: String
    public let configPath: String?
    public let entries: [ThirdPartyHookMatchEntry]

    public var id: String { "\(kind):\(name)" }
    public var isBrokenBinary: Bool { kind == "broken_binary" }

    public init(
        kind: String,
        name: String,
        missingPath: String? = nil,
        events: [String]? = nil,
        message: String,
        configPath: String? = nil,
        entries: [ThirdPartyHookMatchEntry] = []
    ) {
        self.kind = kind
        self.name = name
        self.missingPath = missingPath
        self.events = events
        self.message = message
        self.configPath = configPath
        self.entries = entries
    }

    private enum CodingKeys: String, CodingKey {
        case kind, name, missingPath, events, message, configPath, entries
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = container.tolerant(String.self, forKey: .kind) ?? "coexisting_hook"
        name = container.tolerant(String.self, forKey: .name) ?? "第三方 Hook"
        missingPath = container.tolerant(String.self, forKey: .missingPath)
        events = container.lossyOptionalArray(String.self, forKey: .events)
        message = container.tolerant(String.self, forKey: .message) ?? ""
        configPath = container.tolerant(String.self, forKey: .configPath)
        entries = container.lossyArray(ThirdPartyHookMatchEntry.self, forKey: .entries)
    }
}

public enum AdapterHealthState: String, Codable, Equatable, Sendable {
    case healthy
    case degraded
    case schemaMismatch = "schema_mismatch"
    case permissionDenied = "permission_denied"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AdapterHealthState(rawValue: raw) ?? .degraded
    }
}

public struct AdapterHealthStatus: Codable, Equatable, Sendable {
    public let state: AdapterHealthState
    public let code: String?
    public let message: String?
    public let consecutiveFailures: Int
    public let lastHealthyAt: Double?
    public let degradedSince: Double?

    public var isDegraded: Bool { state != .healthy }

    public init(
        state: AdapterHealthState,
        code: String? = nil,
        message: String? = nil,
        consecutiveFailures: Int = 0,
        lastHealthyAt: Double? = nil,
        degradedSince: Double? = nil
    ) {
        self.state = state
        self.code = code
        self.message = message
        self.consecutiveFailures = consecutiveFailures
        self.lastHealthyAt = lastHealthyAt
        self.degradedSince = degradedSince
    }

    private enum CodingKeys: String, CodingKey {
        case state
        case code
        case message
        case consecutiveFailures
        case lastHealthyAt
        case degradedSince
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        state = container.tolerant(AdapterHealthState.self, forKey: .state) ?? .degraded
        code = container.tolerant(String.self, forKey: .code)
        message = container.tolerant(String.self, forKey: .message)
        consecutiveFailures = container.tolerant(Int.self, forKey: .consecutiveFailures) ?? 0
        lastHealthyAt = container.tolerant(Double.self, forKey: .lastHealthyAt)
        degradedSince = container.tolerant(Double.self, forKey: .degradedSince)
    }
}

public struct AgentSourceStatus: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public var monitoringEnabled: Bool
    public let detectedOnDisk: Bool
    public let activeSessionCount: Int
    public let hookSupported: Bool
    public var hookInstalled: Bool
    public let hookConfigPath: String?
    public let harnessPackSupported: Bool
    public let harnessPackInstalled: Bool
    public let harnessPackPath: String?
    public let usage: AgentSourceUsage?
    public let hookIssues: [ThirdPartyHookIssue]
    public let hookDrifted: Bool
    public let adapterHealth: AdapterHealthStatus?

    public init(
        id: String,
        monitoringEnabled: Bool,
        detectedOnDisk: Bool,
        activeSessionCount: Int,
        hookSupported: Bool,
        hookInstalled: Bool,
        hookConfigPath: String? = nil,
        harnessPackSupported: Bool = false,
        harnessPackInstalled: Bool = false,
        harnessPackPath: String? = nil,
        usage: AgentSourceUsage? = nil,
        hookIssues: [ThirdPartyHookIssue] = [],
        hookDrifted: Bool = false,
        adapterHealth: AdapterHealthStatus? = nil
    ) {
        self.id = id
        self.monitoringEnabled = monitoringEnabled
        self.detectedOnDisk = detectedOnDisk
        self.activeSessionCount = activeSessionCount
        self.hookSupported = hookSupported
        self.hookInstalled = hookInstalled
        self.hookConfigPath = hookConfigPath
        self.harnessPackSupported = harnessPackSupported
        self.harnessPackInstalled = harnessPackInstalled
        self.harnessPackPath = harnessPackPath
        self.usage = usage
        self.hookIssues = hookIssues
        self.hookDrifted = hookDrifted
        self.adapterHealth = adapterHealth
    }

    private enum CodingKeys: String, CodingKey {
        case id, monitoringEnabled, detectedOnDisk, activeSessionCount
        case hookSupported, hookInstalled, hookConfigPath
        case harnessPackSupported, harnessPackInstalled, harnessPackPath
        case usage, hookIssues, hookDrifted, adapterHealth
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? ""
        monitoringEnabled = container.tolerant(Bool.self, forKey: .monitoringEnabled) ?? true
        detectedOnDisk = container.tolerant(Bool.self, forKey: .detectedOnDisk) ?? false
        activeSessionCount = container.tolerant(Int.self, forKey: .activeSessionCount) ?? 0
        hookSupported = container.tolerant(Bool.self, forKey: .hookSupported) ?? false
        hookInstalled = container.tolerant(Bool.self, forKey: .hookInstalled) ?? false
        hookConfigPath = container.tolerant(String.self, forKey: .hookConfigPath)
        harnessPackSupported = container.tolerant(Bool.self, forKey: .harnessPackSupported) ?? false
        harnessPackInstalled = container.tolerant(Bool.self, forKey: .harnessPackInstalled) ?? false
        harnessPackPath = container.tolerant(String.self, forKey: .harnessPackPath)
        usage = container.tolerant(AgentSourceUsage.self, forKey: .usage)
        hookIssues = container.lossyArray(ThirdPartyHookIssue.self, forKey: .hookIssues)
        hookDrifted = container.tolerant(Bool.self, forKey: .hookDrifted) ?? false
        adapterHealth = container.tolerant(AdapterHealthStatus.self, forKey: .adapterHealth)
    }

    public var parsedSourceId: ManagedAgentSourceId? {
        ManagedAgentSourceId(rawValue: id)
    }
}

public enum SourceControlOp: String, Codable, Sendable, Equatable {
    case setMonitoring = "set_monitoring"
    case installHook = "install_hook"
    case uninstallHook = "uninstall_hook"
    case installHarnessPack = "install_harness_pack"
    case uninstallHarnessPack = "uninstall_harness_pack"
    case setHarnessPlaybook = "set_harness_playbook"
    case promoteHarnessPackTop = "promote_harness_pack_top"
    case removeThirdPartyHook = "remove_third_party_hook"
    case dismissHookDrift = "dismiss_hook_drift"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = SourceControlOp(rawValue: raw) ?? .setMonitoring
    }
}

public struct SourceControlAction: Codable, Sendable, Equatable {
    public let sourceId: String
    public let op: SourceControlOp
    public let enabled: Bool?
    public let playbookId: String?
    public let hookName: String?
    public let hookCommands: [String]?

    public init(
        sourceId: String,
        op: SourceControlOp,
        enabled: Bool? = nil,
        playbookId: String? = nil,
        hookName: String? = nil,
        hookCommands: [String]? = nil
    ) {
        self.sourceId = sourceId
        self.op = op
        self.enabled = enabled
        self.playbookId = playbookId
        self.hookName = hookName
        self.hookCommands = hookCommands
    }
}

public struct SourceControlResult: Codable, Sendable, Equatable {
    public let sourceId: String
    public let op: SourceControlOp
    public let ok: Bool
    public let message: String?

    private enum CodingKeys: String, CodingKey {
        case sourceId, op, ok, message
    }

    public init(sourceId: String, op: SourceControlOp, ok: Bool, message: String? = nil) {
        self.sourceId = sourceId
        self.op = op
        self.ok = ok
        self.message = message
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sourceId = container.tolerant(String.self, forKey: .sourceId) ?? ""
        op = container.tolerant(SourceControlOp.self, forKey: .op) ?? .setMonitoring
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        message = container.tolerant(String.self, forKey: .message)
    }
}

// ============================================================================
// Foreground Host Focus State & Deferral Policy (Phase 4A)
// ============================================================================

public struct ClientFocusState: Codable, Sendable, Equatable {
    public let frontmostBundleId: String?
    public let frontmostAppName: String?
    public let frontmostPid: Int?
    public let mountedAntigravitySessionIds: [String]?
    public let deferralMode: String?
    public let updatedAt: Double?
    public let isScreenLocked: Bool?
    public let isDisplaysAsleep: Bool?
    public let isScreensaverRunning: Bool?
    public let idleSeconds: Double?
    public let presenceState: String?

    public init(
        frontmostBundleId: String? = nil,
        frontmostAppName: String? = nil,
        frontmostPid: Int? = nil,
        mountedAntigravitySessionIds: [String]? = nil,
        deferralMode: String? = nil,
        updatedAt: Double? = nil,
        isScreenLocked: Bool? = nil,
        isDisplaysAsleep: Bool? = nil,
        isScreensaverRunning: Bool? = nil,
        idleSeconds: Double? = nil,
        presenceState: String? = nil
    ) {
        self.frontmostBundleId = frontmostBundleId
        self.frontmostAppName = frontmostAppName
        self.frontmostPid = frontmostPid
        self.mountedAntigravitySessionIds = mountedAntigravitySessionIds
        self.deferralMode = deferralMode
        self.updatedAt = updatedAt
        self.isScreenLocked = isScreenLocked
        self.isDisplaysAsleep = isDisplaysAsleep
        self.isScreensaverRunning = isScreensaverRunning
        self.idleSeconds = idleSeconds
        self.presenceState = presenceState
    }

    private enum CodingKeys: String, CodingKey {
        case frontmostBundleId, frontmostAppName, frontmostPid
        case mountedAntigravitySessionIds, deferralMode, updatedAt
        case isScreenLocked, isDisplaysAsleep, isScreensaverRunning
        case idleSeconds, presenceState
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        frontmostBundleId = container.tolerant(String.self, forKey: .frontmostBundleId)
        frontmostAppName = container.tolerant(String.self, forKey: .frontmostAppName)
        frontmostPid = container.tolerant(Int.self, forKey: .frontmostPid)
        mountedAntigravitySessionIds = container.tolerant([String].self, forKey: .mountedAntigravitySessionIds)
        deferralMode = container.tolerant(String.self, forKey: .deferralMode)
        updatedAt = container.tolerant(Double.self, forKey: .updatedAt)
        isScreenLocked = container.tolerant(Bool.self, forKey: .isScreenLocked)
        isDisplaysAsleep = container.tolerant(Bool.self, forKey: .isDisplaysAsleep)
        isScreensaverRunning = container.tolerant(Bool.self, forKey: .isScreensaverRunning)
        idleSeconds = container.tolerant(Double.self, forKey: .idleSeconds)
        presenceState = container.tolerant(String.self, forKey: .presenceState)
    }
}

// ============================================================================
// Away Presence & Remote/Local Notifications (Phase 7A)
// ============================================================================

public struct RemoteNotifyQuietHours: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let startHour: Int
    public let endHour: Int

    public static let `default` = RemoteNotifyQuietHours(
        enabled: false,
        startHour: 23,
        endHour: 8
    )

    public init(
        enabled: Bool = false,
        startHour: Int = 23,
        endHour: Int = 8
    ) {
        self.enabled = enabled
        self.startHour = startHour
        self.endHour = endHour
    }

    private enum CodingKeys: String, CodingKey {
        case enabled, startHour, endHour
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = container.tolerant(Bool.self, forKey: .enabled) ?? false
        startHour = container.tolerant(Int.self, forKey: .startHour) ?? 23
        endHour = container.tolerant(Int.self, forKey: .endHour) ?? 8
    }
}

public struct RemoteNotifyEvents: Codable, Sendable, Equatable {
    public let approvalPending: Bool
    public let stalledOrRedAlert: Bool
    public let longWaveSettled: Bool

    public static let `default` = RemoteNotifyEvents(
        approvalPending: true,
        stalledOrRedAlert: true,
        longWaveSettled: true
    )

    public init(
        approvalPending: Bool = true,
        stalledOrRedAlert: Bool = true,
        longWaveSettled: Bool = true
    ) {
        self.approvalPending = approvalPending
        self.stalledOrRedAlert = stalledOrRedAlert
        self.longWaveSettled = longWaveSettled
    }

    private enum CodingKeys: String, CodingKey {
        case approvalPending = "approval_pending"
        case stalledOrRedAlert = "stalled_or_red_alert"
        case longWaveSettled = "long_wave_settled"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        approvalPending = container.tolerant(Bool.self, forKey: .approvalPending) ?? true
        stalledOrRedAlert = container.tolerant(Bool.self, forKey: .stalledOrRedAlert) ?? true
        longWaveSettled = container.tolerant(Bool.self, forKey: .longWaveSettled) ?? true
    }
}

public struct InteractionRemoteNotifiedPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let channels: [String]
    public let supportsRemoteDecision: Bool
    public let sentAt: Double

    public init(
        requestId: String,
        channels: [String] = [],
        supportsRemoteDecision: Bool = false,
        sentAt: Double = 0
    ) {
        self.requestId = requestId
        self.channels = channels
        self.supportsRemoteDecision = supportsRemoteDecision
        self.sentAt = sentAt
    }

    private enum CodingKeys: String, CodingKey {
        case requestId
        case channels
        case supportsRemoteDecision
        case sentAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
        channels = container.lossyArray(String.self, forKey: .channels)
        supportsRemoteDecision = container.tolerant(Bool.self, forKey: .supportsRemoteDecision) ?? false
        sentAt = container.tolerant(Double.self, forKey: .sentAt) ?? 0
    }
}

public struct DingtalkStreamConfig: Codable, Equatable, Sendable {
    public var enabled: Bool
    public var clientId: String?
    public var clientSecret: String?
    public var cardTemplateId: String?
    public var robotCode: String?
    public var targetUserIds: [String]
    public var targetOpenConversationIds: [String]
    public var allowHighRiskRemoteAllow: Bool
    public var tokenTtlSec: Int

    public static let `default` = DingtalkStreamConfig()

    public init(
        enabled: Bool = false,
        clientId: String? = nil,
        clientSecret: String? = nil,
        cardTemplateId: String? = nil,
        robotCode: String? = nil,
        targetUserIds: [String] = [],
        targetOpenConversationIds: [String] = [],
        allowHighRiskRemoteAllow: Bool = false,
        tokenTtlSec: Int = 120
    ) {
        self.enabled = enabled
        self.clientId = clientId
        self.clientSecret = clientSecret
        self.cardTemplateId = cardTemplateId
        self.robotCode = robotCode
        self.targetUserIds = targetUserIds
        self.targetOpenConversationIds = targetOpenConversationIds
        self.allowHighRiskRemoteAllow = allowHighRiskRemoteAllow
        self.tokenTtlSec = tokenTtlSec
    }

    private enum CodingKeys: String, CodingKey {
        case enabled
        case clientId
        case clientSecret
        case cardTemplateId
        case robotCode
        case targetUserIds
        case targetOpenConversationIds
        case allowHighRiskRemoteAllow
        case tokenTtlSec
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = container.tolerant(Bool.self, forKey: .enabled) ?? false
        clientId = container.tolerant(String.self, forKey: .clientId)
        clientSecret = container.tolerant(String.self, forKey: .clientSecret)
        cardTemplateId = container.tolerant(String.self, forKey: .cardTemplateId)
        robotCode = container.tolerant(String.self, forKey: .robotCode)
        targetUserIds = container.lossyArray(String.self, forKey: .targetUserIds)
        targetOpenConversationIds = container.lossyArray(String.self, forKey: .targetOpenConversationIds)
        allowHighRiskRemoteAllow = container.tolerant(Bool.self, forKey: .allowHighRiskRemoteAllow) ?? false
        tokenTtlSec = container.tolerant(Int.self, forKey: .tokenTtlSec) ?? 120
    }
}

public struct RemoteNotifyConfig: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let macosLocalNotificationsEnabled: Bool
    public let awayIdleThresholdSec: Int
    public let approvalGraceAwaySec: Int
    public let approvalGraceActiveSec: Int
    public let minWaveDurationSec: Int
    public let cooldownSec: Int
    public let events: RemoteNotifyEvents
    public let quietHours: RemoteNotifyQuietHours
    public var dingtalkStream: DingtalkStreamConfig?

    public static let `default` = RemoteNotifyConfig()

    public var resolvedDingtalkStream: DingtalkStreamConfig {
        dingtalkStream ?? .default
    }

    public init(
        enabled: Bool = false,
        macosLocalNotificationsEnabled: Bool = false,
        awayIdleThresholdSec: Int = 300,
        approvalGraceAwaySec: Int = 5,
        approvalGraceActiveSec: Int = 0,
        minWaveDurationSec: Int = 120,
        cooldownSec: Int = 180,
        events: RemoteNotifyEvents = .default,
        quietHours: RemoteNotifyQuietHours = .default,
        dingtalkStream: DingtalkStreamConfig? = nil
    ) {
        self.enabled = enabled
        self.macosLocalNotificationsEnabled = macosLocalNotificationsEnabled
        self.awayIdleThresholdSec = awayIdleThresholdSec
        self.approvalGraceAwaySec = approvalGraceAwaySec
        self.approvalGraceActiveSec = approvalGraceActiveSec
        self.minWaveDurationSec = minWaveDurationSec
        self.cooldownSec = cooldownSec
        self.events = events
        self.quietHours = quietHours
        self.dingtalkStream = dingtalkStream
    }

    private enum CodingKeys: String, CodingKey {
        case enabled
        case macosLocalNotificationsEnabled
        case awayIdleThresholdSec
        case approvalGraceAwaySec
        case approvalGraceActiveSec
        case minWaveDurationSec
        case cooldownSec
        case events
        case quietHours
        case dingtalkStream
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = container.tolerant(Bool.self, forKey: .enabled) ?? false
        macosLocalNotificationsEnabled = container.tolerant(Bool.self, forKey: .macosLocalNotificationsEnabled) ?? false
        awayIdleThresholdSec = container.tolerant(Int.self, forKey: .awayIdleThresholdSec) ?? 300
        approvalGraceAwaySec = container.tolerant(Int.self, forKey: .approvalGraceAwaySec) ?? 5
        approvalGraceActiveSec = container.tolerant(Int.self, forKey: .approvalGraceActiveSec) ?? 0
        minWaveDurationSec = container.tolerant(Int.self, forKey: .minWaveDurationSec) ?? 120
        cooldownSec = container.tolerant(Int.self, forKey: .cooldownSec) ?? 180
        events = container.tolerant(RemoteNotifyEvents.self, forKey: .events) ?? .default
        quietHours = container.tolerant(RemoteNotifyQuietHours.self, forKey: .quietHours) ?? .default
        dingtalkStream = container.tolerant(DingtalkStreamConfig.self, forKey: .dingtalkStream)
    }
}

public struct OutboundChannelDispatchResult: Codable, Sendable, Equatable {
    public let channelId: String
    public let channelName: String
    /// "macos_local" | "dingtalk_stream"
    public let kind: String
    public let ok: Bool
    public let statusCode: Int?
    public let latencyMs: Int
    public let error: String?

    public init(
        channelId: String,
        channelName: String,
        kind: String,
        ok: Bool,
        statusCode: Int? = nil,
        latencyMs: Int = 0,
        error: String? = nil
    ) {
        self.channelId = channelId
        self.channelName = channelName
        self.kind = kind
        self.ok = ok
        self.statusCode = statusCode
        self.latencyMs = latencyMs
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case channelId, channelName, kind, ok, statusCode, latencyMs, error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        channelId = container.tolerant(String.self, forKey: .channelId) ?? ""
        channelName = container.tolerant(String.self, forKey: .channelName) ?? ""
        kind = container.tolerant(String.self, forKey: .kind) ?? "dingtalk_stream"
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        statusCode = container.tolerant(Int.self, forKey: .statusCode)
        latencyMs = container.tolerant(Int.self, forKey: .latencyMs) ?? 0
        error = container.tolerant(String.self, forKey: .error)
    }
}

public struct LocalNotificationPayload: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let eventKind: String
    public let title: String
    public let subtitle: String?
    public let body: String
    public let workspaceId: String?
    public let cwd: String?
    public let sessionId: String?
    public let requestId: String?
    public let severity: String
    public let createdAt: Double

    public init(
        id: String = UUID().uuidString,
        eventKind: String,
        title: String,
        subtitle: String? = nil,
        body: String,
        workspaceId: String? = nil,
        cwd: String? = nil,
        sessionId: String? = nil,
        requestId: String? = nil,
        severity: String = "info",
        createdAt: Double = 0
    ) {
        self.id = id
        self.eventKind = eventKind
        self.title = title
        self.subtitle = subtitle
        self.body = body
        self.workspaceId = workspaceId
        self.cwd = cwd
        self.sessionId = sessionId
        self.requestId = requestId
        self.severity = severity
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, eventKind, title, subtitle, body, workspaceId, cwd, sessionId, requestId, severity, createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        eventKind = container.tolerant(String.self, forKey: .eventKind) ?? "info"
        title = container.tolerant(String.self, forKey: .title) ?? ""
        subtitle = container.tolerant(String.self, forKey: .subtitle)
        body = container.tolerant(String.self, forKey: .body) ?? ""
        workspaceId = container.tolerant(String.self, forKey: .workspaceId)
        cwd = container.tolerant(String.self, forKey: .cwd)
        sessionId = container.tolerant(String.self, forKey: .sessionId)
        requestId = container.tolerant(String.self, forKey: .requestId)
        severity = container.tolerant(String.self, forKey: .severity) ?? "info"
        createdAt = container.tolerant(Double.self, forKey: .createdAt) ?? 0
    }
}

// ============================================================================
// Harness Efficacy Workshop Snapshot (Phase 4B)
// ============================================================================

public enum HarnessWorkshopStatus: String, Codable, Sendable, Equatable {
    case idle
    case analyzing
    case ready
    case error

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = HarnessWorkshopStatus(rawValue: raw) ?? .idle
    }
}

public struct HarnessScaleCounts: Codable, Sendable, Equatable {
    public let S: Int
    public let M: Int
    public let L: Int

    public init(S: Int = 0, M: Int = 0, L: Int = 0) {
        self.S = S
        self.M = M
        self.L = L
    }

    private enum CodingKeys: String, CodingKey {
        case S, M, L
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        S = container.tolerant(Int.self, forKey: .S) ?? 0
        M = container.tolerant(Int.self, forKey: .M) ?? 0
        L = container.tolerant(Int.self, forKey: .L) ?? 0
    }
}

public struct HarnessPlaybookCase: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let agent: String
    public let projectName: String
    public let occurredAt: Double
    public let summary: String
    public let fileGroups: [[String]]?
    public let highlightTag: String?
    public let estimatedSavedLabel: String?

    public init(
        id: String,
        agent: String = "",
        projectName: String = "",
        occurredAt: Double = 0,
        summary: String = "",
        fileGroups: [[String]]? = nil,
        highlightTag: String? = nil,
        estimatedSavedLabel: String? = nil
    ) {
        self.id = id
        self.agent = agent
        self.projectName = projectName
        self.occurredAt = occurredAt
        self.summary = summary
        self.fileGroups = fileGroups
        self.highlightTag = highlightTag
        self.estimatedSavedLabel = estimatedSavedLabel
    }

    private enum CodingKeys: String, CodingKey {
        case id, agent, projectName, occurredAt, summary, fileGroups, highlightTag, estimatedSavedLabel
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        occurredAt = container.tolerant(Double.self, forKey: .occurredAt) ?? 0
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        fileGroups = container.tolerant([[String]].self, forKey: .fileGroups)
        highlightTag = container.tolerant(String.self, forKey: .highlightTag)
        estimatedSavedLabel = container.tolerant(String.self, forKey: .estimatedSavedLabel)
    }
}

public struct HarnessPlaybookAgentState: Codable, Sendable, Equatable, Identifiable {
    public var id: String { sourceId }

    public let sourceId: String
    public let enabled: Bool
    public let targetPath: String
    public let rulePreview: String
    public let recommended: Bool?
    public let recommendReason: String?
    public let abStatus: String?
    public let abVerdict: String?
    public let abSampleProgress: String?
    public let abBeforeComplianceRate: Double?
    public let abComplianceRate: Double?
    public let abNetBenefitScore: Double?
    public let abEvidenceSummary: String?
    public let abRecommendation: String?
    public let rulePinnedToTop: Bool?
    public let customRuleDetected: Bool?
    public let customRuleExcerpt: String?

    public init(
        sourceId: String,
        enabled: Bool = false,
        targetPath: String = "",
        rulePreview: String = "",
        abStatus: String? = nil,
        abVerdict: String? = nil,
        abSampleProgress: String? = nil,
        abBeforeComplianceRate: Double? = nil,
        abComplianceRate: Double? = nil,
        abNetBenefitScore: Double? = nil,
        abEvidenceSummary: String? = nil,
        abRecommendation: String? = nil,
        recommended: Bool? = nil,
        recommendReason: String? = nil,
        rulePinnedToTop: Bool? = nil,
        customRuleDetected: Bool? = nil,
        customRuleExcerpt: String? = nil
    ) {
        self.sourceId = sourceId
        self.enabled = enabled
        self.targetPath = targetPath
        self.rulePreview = rulePreview
        self.recommended = recommended
        self.recommendReason = recommendReason
        self.abStatus = abStatus
        self.abVerdict = abVerdict
        self.abSampleProgress = abSampleProgress
        self.abBeforeComplianceRate = abBeforeComplianceRate
        self.abComplianceRate = abComplianceRate
        self.abNetBenefitScore = abNetBenefitScore
        self.abEvidenceSummary = abEvidenceSummary
        self.abRecommendation = abRecommendation
        self.rulePinnedToTop = rulePinnedToTop
        self.customRuleDetected = customRuleDetected
        self.customRuleExcerpt = customRuleExcerpt
    }

    private enum CodingKeys: String, CodingKey {
        case sourceId, enabled, targetPath, rulePreview
        case recommended, recommendReason
        case abStatus, abVerdict, abSampleProgress, abBeforeComplianceRate, abComplianceRate, abNetBenefitScore, abEvidenceSummary, abRecommendation, rulePinnedToTop
        case customRuleDetected, customRuleExcerpt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sourceId = container.tolerant(String.self, forKey: .sourceId) ?? ""
        enabled = container.tolerant(Bool.self, forKey: .enabled) ?? false
        targetPath = container.tolerant(String.self, forKey: .targetPath) ?? ""
        rulePreview = container.tolerant(String.self, forKey: .rulePreview) ?? ""
        recommended = container.tolerant(Bool.self, forKey: .recommended)
        recommendReason = container.tolerant(String.self, forKey: .recommendReason)
        abStatus = container.tolerant(String.self, forKey: .abStatus)
        abVerdict = container.tolerant(String.self, forKey: .abVerdict)
        abSampleProgress = container.tolerant(String.self, forKey: .abSampleProgress)
        abBeforeComplianceRate = container.tolerant(Double.self, forKey: .abBeforeComplianceRate)
        abComplianceRate = container.tolerant(Double.self, forKey: .abComplianceRate)
        abNetBenefitScore = container.tolerant(Double.self, forKey: .abNetBenefitScore)
        abEvidenceSummary = container.tolerant(String.self, forKey: .abEvidenceSummary)
        abRecommendation = container.tolerant(String.self, forKey: .abRecommendation)
        rulePinnedToTop = container.tolerant(Bool.self, forKey: .rulePinnedToTop)
        customRuleDetected = container.tolerant(Bool.self, forKey: .customRuleDetected)
        customRuleExcerpt = container.tolerant(String.self, forKey: .customRuleExcerpt)
    }
}

public struct HarnessPlaybookItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let mechanism: String
    public let evidenceSummary: String
    public let evidenceReady: Bool
    public let sampleProgress: String?
    public let painPointHeadline: String?
    public let whyRecommended: String?
    public let cases: [HarnessPlaybookCase]?
    public let agents: [HarnessPlaybookAgentState]

    public init(
        id: String,
        title: String = "",
        subtitle: String = "",
        mechanism: String = "",
        evidenceSummary: String = "",
        evidenceReady: Bool = false,
        sampleProgress: String? = nil,
        agents: [HarnessPlaybookAgentState] = [],
        painPointHeadline: String? = nil,
        whyRecommended: String? = nil,
        cases: [HarnessPlaybookCase]? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.mechanism = mechanism
        self.evidenceSummary = evidenceSummary
        self.evidenceReady = evidenceReady
        self.sampleProgress = sampleProgress
        self.painPointHeadline = painPointHeadline
        self.whyRecommended = whyRecommended
        self.cases = cases
        self.agents = agents
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, subtitle, mechanism, evidenceSummary, evidenceReady, sampleProgress
        case painPointHeadline, whyRecommended, cases, agents
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? ""
        title = container.tolerant(String.self, forKey: .title) ?? ""
        subtitle = container.tolerant(String.self, forKey: .subtitle) ?? ""
        mechanism = container.tolerant(String.self, forKey: .mechanism) ?? ""
        evidenceSummary = container.tolerant(String.self, forKey: .evidenceSummary) ?? ""
        evidenceReady = container.tolerant(Bool.self, forKey: .evidenceReady) ?? false
        sampleProgress = container.tolerant(String.self, forKey: .sampleProgress)
        painPointHeadline = container.tolerant(String.self, forKey: .painPointHeadline)
        whyRecommended = container.tolerant(String.self, forKey: .whyRecommended)
        cases = container.tolerant([HarnessPlaybookCase].self, forKey: .cases)
        agents = container.tolerant([HarnessPlaybookAgentState].self, forKey: .agents) ?? []
    }
}

public struct HarnessCohortRow: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(agent)|\(scale)" }

    public let agent: String
    public let scale: String
    public let sampleCount: Int
    public let planUsageRate: Double
    public let subagentUsageRate: Double
    public let parallelizableRate: Double
    public let medianSpeedup: Double?
    public let reworkRate: Double
    public let correctionRate: Double
    public let compactionRate: Double
    public let medianDurationPerFileMs: Double
    public let medianTokensPerFile: Double?
    public let verifiedPassRate: Double?

    public init(
        agent: String,
        scale: String,
        sampleCount: Int = 0,
        planUsageRate: Double = 0,
        subagentUsageRate: Double = 0,
        parallelizableRate: Double = 0,
        medianSpeedup: Double? = nil,
        reworkRate: Double = 0,
        correctionRate: Double = 0,
        compactionRate: Double = 0,
        medianDurationPerFileMs: Double = 0,
        medianTokensPerFile: Double? = nil,
        verifiedPassRate: Double? = nil
    ) {
        self.agent = agent
        self.scale = scale
        self.sampleCount = sampleCount
        self.planUsageRate = planUsageRate
        self.subagentUsageRate = subagentUsageRate
        self.parallelizableRate = parallelizableRate
        self.medianSpeedup = medianSpeedup
        self.reworkRate = reworkRate
        self.correctionRate = correctionRate
        self.compactionRate = compactionRate
        self.medianDurationPerFileMs = medianDurationPerFileMs
        self.medianTokensPerFile = medianTokensPerFile
        self.verifiedPassRate = verifiedPassRate
    }

    private enum CodingKeys: String, CodingKey {
        case agent, scale, sampleCount, planUsageRate, subagentUsageRate, parallelizableRate
        case medianSpeedup, reworkRate, correctionRate, compactionRate, medianDurationPerFileMs
        case medianTokensPerFile, verifiedPassRate
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        scale = container.tolerant(String.self, forKey: .scale) ?? "S"
        sampleCount = container.tolerant(Int.self, forKey: .sampleCount) ?? 0
        planUsageRate = container.tolerant(Double.self, forKey: .planUsageRate) ?? 0
        subagentUsageRate = container.tolerant(Double.self, forKey: .subagentUsageRate) ?? 0
        parallelizableRate = container.tolerant(Double.self, forKey: .parallelizableRate) ?? 0
        medianSpeedup = container.tolerant(Double.self, forKey: .medianSpeedup)
        reworkRate = container.tolerant(Double.self, forKey: .reworkRate) ?? 0
        correctionRate = container.tolerant(Double.self, forKey: .correctionRate) ?? 0
        compactionRate = container.tolerant(Double.self, forKey: .compactionRate) ?? 0
        medianDurationPerFileMs = container.tolerant(Double.self, forKey: .medianDurationPerFileMs) ?? 0
        medianTokensPerFile = container.tolerant(Double.self, forKey: .medianTokensPerFile)
        verifiedPassRate = container.tolerant(Double.self, forKey: .verifiedPassRate)
    }
}

public struct HarnessWorkshopInsight: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let scale: String
    public let agent: String?
    public let title: String
    public let summary: String
    public let severity: String
    public let playbookId: String?
    public let actionType: String?
    public let actionLabel: String?

    public init(
        id: String,
        kind: String = "",
        scale: String = "",
        agent: String? = nil,
        title: String = "",
        summary: String = "",
        severity: String = "info",
        playbookId: String? = nil,
        actionType: String? = nil,
        actionLabel: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.scale = scale
        self.agent = agent
        self.title = title
        self.summary = summary
        self.severity = severity
        self.playbookId = playbookId
        self.actionType = actionType
        self.actionLabel = actionLabel
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, scale, agent, title, summary, severity
        case playbookId, actionType, actionLabel
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        kind = container.tolerant(String.self, forKey: .kind) ?? ""
        scale = container.tolerant(String.self, forKey: .scale) ?? ""
        agent = container.tolerant(String.self, forKey: .agent)
        title = container.tolerant(String.self, forKey: .title) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "info"
        playbookId = container.tolerant(String.self, forKey: .playbookId)
        actionType = container.tolerant(String.self, forKey: .actionType)
        actionLabel = container.tolerant(String.self, forKey: .actionLabel)
    }
}

public struct HarnessWorkshopSnapshot: Codable, Sendable, Equatable {
    public let status: HarnessWorkshopStatus
    public let days: Int
    public let minSamples: Int
    public let lastAnalyzedAt: Double?
    public let durationMs: Double?
    public let scannedSessions: Int
    public let totalEpisodes: Int
    public let mutatingEpisodes: Int
    public let scaleCounts: HarnessScaleCounts
    public let playbooks: [HarnessPlaybookItem]
    public let recommendationCount: Int?
    public let matrix: [HarnessCohortRow]
    public let insights: [HarnessWorkshopInsight]
    public let errorMessage: String?

    public init(
        status: HarnessWorkshopStatus = .idle,
        days: Int = 14,
        minSamples: Int = 5,
        lastAnalyzedAt: Double? = nil,
        durationMs: Double? = nil,
        scannedSessions: Int = 0,
        totalEpisodes: Int = 0,
        mutatingEpisodes: Int = 0,
        scaleCounts: HarnessScaleCounts = HarnessScaleCounts(),
        playbooks: [HarnessPlaybookItem] = [],
        matrix: [HarnessCohortRow] = [],
        insights: [HarnessWorkshopInsight] = [],
        errorMessage: String? = nil,
        recommendationCount: Int? = nil
    ) {
        self.status = status
        self.days = days
        self.minSamples = minSamples
        self.lastAnalyzedAt = lastAnalyzedAt
        self.durationMs = durationMs
        self.scannedSessions = scannedSessions
        self.totalEpisodes = totalEpisodes
        self.mutatingEpisodes = mutatingEpisodes
        self.scaleCounts = scaleCounts
        self.playbooks = playbooks
        self.recommendationCount = recommendationCount
        self.matrix = matrix
        self.insights = insights
        self.errorMessage = errorMessage
    }

    private enum CodingKeys: String, CodingKey {
        case status, days, minSamples, lastAnalyzedAt, durationMs
        case scannedSessions, totalEpisodes, mutatingEpisodes, scaleCounts
        case playbooks, recommendationCount, matrix, insights, errorMessage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = container.tolerant(HarnessWorkshopStatus.self, forKey: .status) ?? .idle
        days = container.tolerant(Int.self, forKey: .days) ?? 0
        minSamples = container.tolerant(Int.self, forKey: .minSamples) ?? 0
        lastAnalyzedAt = container.tolerant(Double.self, forKey: .lastAnalyzedAt)
        durationMs = container.tolerant(Double.self, forKey: .durationMs)
        scannedSessions = container.tolerant(Int.self, forKey: .scannedSessions) ?? 0
        totalEpisodes = container.tolerant(Int.self, forKey: .totalEpisodes) ?? 0
        mutatingEpisodes = container.tolerant(Int.self, forKey: .mutatingEpisodes) ?? 0
        scaleCounts = container.tolerant(HarnessScaleCounts.self, forKey: .scaleCounts) ?? HarnessScaleCounts()
        playbooks = container.tolerant([HarnessPlaybookItem].self, forKey: .playbooks) ?? []
        recommendationCount = container.tolerant(Int.self, forKey: .recommendationCount)
        matrix = container.tolerant([HarnessCohortRow].self, forKey: .matrix) ?? []
        insights = container.tolerant([HarnessWorkshopInsight].self, forKey: .insights) ?? []
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
    }
}

// ============================================================================
// Managed Artifacts Inventory & Clean Uninstall (Phase 5)
// ============================================================================

public enum ManagedArtifactCategory: String, Codable, Sendable, Equatable, CaseIterable {
    case hook = "hook"
    case efficiencyFence = "efficiency_fence"
    case handbookSkill = "handbook_skill"
    case handbookRule = "handbook_rule"
    case policyGuard = "policy_guard"
    case launchAgent = "launch_agent"
    case contextPolicy = "context_policy"
    case legacyRule = "legacy_rule"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ManagedArtifactCategory(rawValue: raw) ?? .legacyRule
    }
}

public enum ManagedArtifactScope: String, Codable, Sendable, Equatable {
    case global = "global"
    case project = "project"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ManagedArtifactScope(rawValue: raw) ?? .global
    }
}

public enum ManagedArtifactStatus: String, Codable, Sendable, Equatable {
    case active = "active"
    case legacy = "legacy"
    case missing = "missing"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ManagedArtifactStatus(rawValue: raw) ?? .active
    }
}

public enum ArtifactUninstallMode: String, Codable, Sendable, Equatable {
    case externalOnly = "external_only"
    case purgeLocalData = "purge_local_data"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ArtifactUninstallMode(rawValue: raw) ?? .externalOnly
    }
}

public enum ArtifactEffectivenessStatus: String, Codable, Sendable, Equatable {
    case effective
    case violated
    case highNoise = "high_noise"
    case dormant
    case observing

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ArtifactEffectivenessStatus(rawValue: raw) ?? .observing
    }
}

public struct ArtifactEffectivenessReport: Codable, Sendable, Equatable {
    public let status: ArtifactEffectivenessStatus
    public let badgeLabel: String
    public let detail: String
    public let suggestedAction: String?
    public let activeDays: Int
    public let beforeRecurrenceCount: Int?
    public let afterRecurrenceCount: Int?
    public let recurrenceDeltaRatio: Double?
    public let skillInvocationCount: Int?
    public let estimatedSavedSeconds: Int?
    public let denyCount: Int?
    public let confirmCount: Int?
    public let overrideAllowCount: Int?
    public let precisionRate: Double?
    public let lastHitAt: Double?

    private enum CodingKeys: String, CodingKey {
        case status, badgeLabel, detail, suggestedAction, activeDays
        case beforeRecurrenceCount, afterRecurrenceCount, recurrenceDeltaRatio
        case skillInvocationCount, estimatedSavedSeconds
        case denyCount, confirmCount, overrideAllowCount, precisionRate, lastHitAt
    }

    public init(
        status: ArtifactEffectivenessStatus = .observing,
        badgeLabel: String = "",
        detail: String = "",
        suggestedAction: String? = nil,
        activeDays: Int = 0,
        beforeRecurrenceCount: Int? = nil,
        afterRecurrenceCount: Int? = nil,
        recurrenceDeltaRatio: Double? = nil,
        skillInvocationCount: Int? = nil,
        estimatedSavedSeconds: Int? = nil,
        denyCount: Int? = nil,
        confirmCount: Int? = nil,
        overrideAllowCount: Int? = nil,
        precisionRate: Double? = nil,
        lastHitAt: Double? = nil
    ) {
        self.status = status
        self.badgeLabel = badgeLabel
        self.detail = detail
        self.suggestedAction = suggestedAction
        self.activeDays = activeDays
        self.beforeRecurrenceCount = beforeRecurrenceCount
        self.afterRecurrenceCount = afterRecurrenceCount
        self.recurrenceDeltaRatio = recurrenceDeltaRatio
        self.skillInvocationCount = skillInvocationCount
        self.estimatedSavedSeconds = estimatedSavedSeconds
        self.denyCount = denyCount
        self.confirmCount = confirmCount
        self.overrideAllowCount = overrideAllowCount
        self.precisionRate = precisionRate
        self.lastHitAt = lastHitAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = container.tolerant(ArtifactEffectivenessStatus.self, forKey: .status) ?? .observing
        badgeLabel = container.tolerant(String.self, forKey: .badgeLabel) ?? ""
        detail = container.tolerant(String.self, forKey: .detail) ?? ""
        suggestedAction = container.tolerant(String.self, forKey: .suggestedAction)
        activeDays = container.tolerant(Int.self, forKey: .activeDays) ?? 0
        beforeRecurrenceCount = container.tolerant(Int.self, forKey: .beforeRecurrenceCount)
        afterRecurrenceCount = container.tolerant(Int.self, forKey: .afterRecurrenceCount)
        recurrenceDeltaRatio = container.tolerant(Double.self, forKey: .recurrenceDeltaRatio)
        skillInvocationCount = container.tolerant(Int.self, forKey: .skillInvocationCount)
        estimatedSavedSeconds = container.tolerant(Int.self, forKey: .estimatedSavedSeconds)
        denyCount = container.tolerant(Int.self, forKey: .denyCount)
        confirmCount = container.tolerant(Int.self, forKey: .confirmCount)
        overrideAllowCount = container.tolerant(Int.self, forKey: .overrideAllowCount)
        precisionRate = container.tolerant(Double.self, forKey: .precisionRate)
        lastHitAt = container.tolerant(Double.self, forKey: .lastHitAt)
    }
}

public struct ManagedArtifactItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let category: ManagedArtifactCategory
    public let scope: ManagedArtifactScope
    public let sourceId: String?
    public let title: String
    public let description: String
    public let origin: String
    public let targetPath: String
    public let displayPath: String
    public let status: ManagedArtifactStatus
    public let removable: Bool
    public let projectName: String?
    public let projectCwd: String?
    public let lineCount: Int?
    public let estimatedTokens: Int?
    public let preview: String?
    public let updatedAt: Double?
    public let effectiveness: ArtifactEffectivenessReport?

    public init(
        id: String,
        category: ManagedArtifactCategory = .hook,
        scope: ManagedArtifactScope = .global,
        sourceId: String? = nil,
        title: String = "",
        description: String = "",
        origin: String = "",
        targetPath: String = "",
        displayPath: String = "",
        status: ManagedArtifactStatus = .active,
        removable: Bool = true,
        projectName: String? = nil,
        projectCwd: String? = nil,
        lineCount: Int? = nil,
        estimatedTokens: Int? = nil,
        preview: String? = nil,
        updatedAt: Double? = nil,
        effectiveness: ArtifactEffectivenessReport? = nil
    ) {
        self.id = id
        self.category = category
        self.scope = scope
        self.sourceId = sourceId
        self.title = title
        self.description = description
        self.origin = origin
        self.targetPath = targetPath
        self.displayPath = displayPath
        self.status = status
        self.removable = removable
        self.projectName = projectName
        self.projectCwd = projectCwd
        self.lineCount = lineCount
        self.estimatedTokens = estimatedTokens
        self.preview = preview
        self.updatedAt = updatedAt
        self.effectiveness = effectiveness
    }

    private enum CodingKeys: String, CodingKey {
        case id, category, scope, sourceId, title, description, origin
        case targetPath, displayPath, status, removable
        case projectName, projectCwd, lineCount, estimatedTokens, preview, updatedAt
        case effectiveness
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        category = container.tolerant(ManagedArtifactCategory.self, forKey: .category) ?? .legacyRule
        scope = container.tolerant(ManagedArtifactScope.self, forKey: .scope) ?? .global
        sourceId = container.tolerant(String.self, forKey: .sourceId)
        title = container.tolerant(String.self, forKey: .title) ?? ""
        description = container.tolerant(String.self, forKey: .description) ?? ""
        origin = container.tolerant(String.self, forKey: .origin) ?? ""
        targetPath = container.tolerant(String.self, forKey: .targetPath) ?? ""
        displayPath = container.tolerant(String.self, forKey: .displayPath) ?? ""
        status = container.tolerant(ManagedArtifactStatus.self, forKey: .status) ?? .active
        removable = container.tolerant(Bool.self, forKey: .removable) ?? true
        projectName = container.tolerant(String.self, forKey: .projectName)
        projectCwd = container.tolerant(String.self, forKey: .projectCwd)
        lineCount = container.tolerant(Int.self, forKey: .lineCount)
        estimatedTokens = container.tolerant(Int.self, forKey: .estimatedTokens)
        preview = container.tolerant(String.self, forKey: .preview)
        updatedAt = container.tolerant(Double.self, forKey: .updatedAt)
        effectiveness = container.tolerant(ArtifactEffectivenessReport.self, forKey: .effectiveness)
    }
}

public struct ManagedArtifactsSummary: Codable, Sendable, Equatable {
    public let activeCount: Int
    public let legacyCount: Int
    public let hookCount: Int
    public let fenceCount: Int
    public let handbookRuleCount: Int
    public let policyGuardCount: Int
    public let totalEstimatedTokens: Int
    public let effectiveCount: Int?
    public let attentionCount: Int?

    public init(
        activeCount: Int = 0,
        legacyCount: Int = 0,
        hookCount: Int = 0,
        fenceCount: Int = 0,
        handbookRuleCount: Int = 0,
        policyGuardCount: Int = 0,
        totalEstimatedTokens: Int = 0,
        effectiveCount: Int? = nil,
        attentionCount: Int? = nil
    ) {
        self.activeCount = activeCount
        self.legacyCount = legacyCount
        self.hookCount = hookCount
        self.fenceCount = fenceCount
        self.handbookRuleCount = handbookRuleCount
        self.policyGuardCount = policyGuardCount
        self.totalEstimatedTokens = totalEstimatedTokens
        self.effectiveCount = effectiveCount
        self.attentionCount = attentionCount
    }

    private enum CodingKeys: String, CodingKey {
        case activeCount, legacyCount, hookCount, fenceCount
        case handbookRuleCount, policyGuardCount, totalEstimatedTokens
        case effectiveCount, attentionCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        activeCount = container.tolerant(Int.self, forKey: .activeCount) ?? 0
        legacyCount = container.tolerant(Int.self, forKey: .legacyCount) ?? 0
        hookCount = container.tolerant(Int.self, forKey: .hookCount) ?? 0
        fenceCount = container.tolerant(Int.self, forKey: .fenceCount) ?? 0
        handbookRuleCount = container.tolerant(Int.self, forKey: .handbookRuleCount) ?? 0
        policyGuardCount = container.tolerant(Int.self, forKey: .policyGuardCount) ?? 0
        totalEstimatedTokens = container.tolerant(Int.self, forKey: .totalEstimatedTokens) ?? 0
        effectiveCount = container.tolerant(Int.self, forKey: .effectiveCount)
        attentionCount = container.tolerant(Int.self, forKey: .attentionCount)
    }
}

public struct ManagedArtifactsSnapshot: Codable, Sendable, Equatable {
    public let scannedAt: Double
    public let vigilRoot: String
    public let handbookDir: String
    public let items: [ManagedArtifactItem]
    public let summary: ManagedArtifactsSummary

    public init(
        scannedAt: Double = 0,
        vigilRoot: String = "~/.vigil",
        handbookDir: String = "~/.vigil/handbook",
        items: [ManagedArtifactItem] = [],
        summary: ManagedArtifactsSummary = ManagedArtifactsSummary()
    ) {
        self.scannedAt = scannedAt
        self.vigilRoot = vigilRoot
        self.handbookDir = handbookDir
        self.items = items
        self.summary = summary
    }

    private enum CodingKeys: String, CodingKey {
        case scannedAt, vigilRoot, handbookDir, items, summary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        scannedAt = container.tolerant(Double.self, forKey: .scannedAt) ?? 0
        vigilRoot = container.tolerant(String.self, forKey: .vigilRoot) ?? ""
        handbookDir = container.tolerant(String.self, forKey: .handbookDir) ?? ""
        items = container.tolerant([ManagedArtifactItem].self, forKey: .items) ?? []
        summary = container.tolerant(ManagedArtifactsSummary.self, forKey: .summary) ?? ManagedArtifactsSummary()
    }
}

// ============================================================================
// Cost Audit (Token 耗能解剖) Snapshot & IPC Contracts
// ============================================================================

public enum CostAuditStatus: String, Codable, Sendable, Equatable {
    case idle
    case analyzing
    case ready
    case error

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CostAuditStatus(rawValue: raw) ?? .idle
    }
}

public struct CostAuditTotals: Codable, Sendable, Equatable {
    public let taskCount: Int
    public let sessionCount: Int
    public let subagentCallCount: Int
    public let burnInput: Int
    public let burnOutput: Int
    public let cacheRead: Int
    public let cacheWrite: Int
    public let subagentBurnTokens: Int
    public let estimatedWastedBurnTokens: Int
    public let actionableWastedBurnTokens: Int?
    public let cacheCliffBurnTokens: Int?
    public let wasteRatio: Double
    public let costUsd: Double?

    public init(
        taskCount: Int = 0,
        sessionCount: Int = 0,
        subagentCallCount: Int = 0,
        burnInput: Int = 0,
        burnOutput: Int = 0,
        cacheRead: Int = 0,
        cacheWrite: Int = 0,
        subagentBurnTokens: Int = 0,
        estimatedWastedBurnTokens: Int = 0,
        actionableWastedBurnTokens: Int? = nil,
        cacheCliffBurnTokens: Int? = nil,
        wasteRatio: Double = 0,
        costUsd: Double? = nil
    ) {
        self.taskCount = taskCount
        self.sessionCount = sessionCount
        self.subagentCallCount = subagentCallCount
        self.burnInput = burnInput
        self.burnOutput = burnOutput
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.subagentBurnTokens = subagentBurnTokens
        self.estimatedWastedBurnTokens = estimatedWastedBurnTokens
        self.actionableWastedBurnTokens = actionableWastedBurnTokens
        self.cacheCliffBurnTokens = cacheCliffBurnTokens
        self.wasteRatio = wasteRatio
        self.costUsd = costUsd
    }

    private enum CodingKeys: String, CodingKey {
        case taskCount, sessionCount, subagentCallCount
        case burnInput, burnOutput, cacheRead, cacheWrite
        case subagentBurnTokens, estimatedWastedBurnTokens, actionableWastedBurnTokens, cacheCliffBurnTokens, wasteRatio, costUsd
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        taskCount = container.tolerant(Int.self, forKey: .taskCount) ?? 0
        sessionCount = container.tolerant(Int.self, forKey: .sessionCount) ?? 0
        subagentCallCount = container.tolerant(Int.self, forKey: .subagentCallCount) ?? 0
        burnInput = container.tolerant(Int.self, forKey: .burnInput) ?? 0
        burnOutput = container.tolerant(Int.self, forKey: .burnOutput) ?? 0
        cacheRead = container.tolerant(Int.self, forKey: .cacheRead) ?? 0
        cacheWrite = container.tolerant(Int.self, forKey: .cacheWrite) ?? 0
        subagentBurnTokens = container.tolerant(Int.self, forKey: .subagentBurnTokens) ?? 0
        estimatedWastedBurnTokens = container.tolerant(Int.self, forKey: .estimatedWastedBurnTokens) ?? 0
        actionableWastedBurnTokens = container.tolerant(Int.self, forKey: .actionableWastedBurnTokens)
        cacheCliffBurnTokens = container.tolerant(Int.self, forKey: .cacheCliffBurnTokens)
        wasteRatio = container.tolerant(Double.self, forKey: .wasteRatio) ?? 0
        costUsd = container.tolerant(Double.self, forKey: .costUsd)
    }
}

public struct CostAuditAgentRow: Codable, Sendable, Equatable, Identifiable {
    public var id: String { agent }

    public let agent: String
    public let taskCount: Int
    public let subagentCallCount: Int
    public let burnInput: Int
    public let burnOutput: Int
    public let cacheRead: Int
    public let cacheWrite: Int
    public let estimatedWastedBurnTokens: Int

    public init(
        agent: String,
        taskCount: Int = 0,
        subagentCallCount: Int = 0,
        burnInput: Int = 0,
        burnOutput: Int = 0,
        cacheRead: Int = 0,
        cacheWrite: Int = 0,
        estimatedWastedBurnTokens: Int = 0
    ) {
        self.agent = agent
        self.taskCount = taskCount
        self.subagentCallCount = subagentCallCount
        self.burnInput = burnInput
        self.burnOutput = burnOutput
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.estimatedWastedBurnTokens = estimatedWastedBurnTokens
    }

    private enum CodingKeys: String, CodingKey {
        case agent, taskCount, subagentCallCount
        case burnInput, burnOutput, cacheRead, cacheWrite, estimatedWastedBurnTokens
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        taskCount = container.tolerant(Int.self, forKey: .taskCount) ?? 0
        subagentCallCount = container.tolerant(Int.self, forKey: .subagentCallCount) ?? 0
        burnInput = container.tolerant(Int.self, forKey: .burnInput) ?? 0
        burnOutput = container.tolerant(Int.self, forKey: .burnOutput) ?? 0
        cacheRead = container.tolerant(Int.self, forKey: .cacheRead) ?? 0
        cacheWrite = container.tolerant(Int.self, forKey: .cacheWrite) ?? 0
        estimatedWastedBurnTokens = container.tolerant(Int.self, forKey: .estimatedWastedBurnTokens) ?? 0
    }
}

public struct CostWasteFinding: Codable, Sendable, Equatable, Identifiable {
    public var id: String {
        let seqKey = evidenceTurnSeqs.map(String.init).joined(separator: ",")
        return "\(kind)|\(title)|\(seqKey)|\(highlightTool ?? "")|\(highlightTarget ?? "")"
    }

    public let kind: String
    public let severity: String
    public let title: String
    public let summary: String
    public let wastedBurnTokens: Int
    public let amplifiedCacheTokens: Int
    public let evidenceTurnSeqs: [Int]
    public let highlightTool: String?
    public let highlightTarget: String?
    public let actionKind: String
    public let recommendedPlaybookId: String?
    public let habitTip: String?

    public init(
        kind: String,
        severity: String = "medium",
        title: String = "",
        summary: String = "",
        wastedBurnTokens: Int = 0,
        amplifiedCacheTokens: Int = 0,
        evidenceTurnSeqs: [Int] = [],
        highlightTool: String? = nil,
        highlightTarget: String? = nil,
        actionKind: String = "habit_tip",
        recommendedPlaybookId: String? = nil,
        habitTip: String? = nil
    ) {
        self.kind = kind
        self.severity = severity
        self.title = title
        self.summary = summary
        self.wastedBurnTokens = wastedBurnTokens
        self.amplifiedCacheTokens = amplifiedCacheTokens
        self.evidenceTurnSeqs = evidenceTurnSeqs
        self.highlightTool = highlightTool
        self.highlightTarget = highlightTarget
        self.actionKind = actionKind
        self.recommendedPlaybookId = recommendedPlaybookId
        self.habitTip = habitTip
    }

    private enum CodingKeys: String, CodingKey {
        case kind, severity, title, summary
        case wastedBurnTokens, amplifiedCacheTokens, evidenceTurnSeqs
        case highlightTool, highlightTarget, actionKind, recommendedPlaybookId, habitTip
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = container.tolerant(String.self, forKey: .kind) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "medium"
        title = container.tolerant(String.self, forKey: .title) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        wastedBurnTokens = container.tolerant(Int.self, forKey: .wastedBurnTokens) ?? 0
        amplifiedCacheTokens = container.tolerant(Int.self, forKey: .amplifiedCacheTokens) ?? 0
        evidenceTurnSeqs = container.tolerant([Int].self, forKey: .evidenceTurnSeqs) ?? []
        highlightTool = container.tolerant(String.self, forKey: .highlightTool)
        highlightTarget = container.tolerant(String.self, forKey: .highlightTarget)
        actionKind = container.tolerant(String.self, forKey: .actionKind) ?? "habit_tip"
        recommendedPlaybookId = container.tolerant(String.self, forKey: .recommendedPlaybookId)
        habitTip = container.tolerant(String.self, forKey: .habitTip)
    }
}

public struct TaskSubagentNode: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sourceKind: String
    public let agent: String
    public let model: String?
    public let turns: Int
    public let burnInput: Int
    public let burnOutput: Int
    public let cacheRead: Int
    public let cacheWrite: Int
    public let costUsd: Double?
    public let exitCode: Int?
    public let failed: Bool
    public let duplicateReadFiles: [String]
    public let startedAt: Double
    public let durationMs: Double

    public init(
        id: String,
        sourceKind: String = "",
        agent: String = "",
        model: String? = nil,
        turns: Int = 0,
        burnInput: Int = 0,
        burnOutput: Int = 0,
        cacheRead: Int = 0,
        cacheWrite: Int = 0,
        costUsd: Double? = nil,
        exitCode: Int? = nil,
        failed: Bool = false,
        duplicateReadFiles: [String] = [],
        startedAt: Double = 0,
        durationMs: Double = 0
    ) {
        self.id = id
        self.sourceKind = sourceKind
        self.agent = agent
        self.model = model
        self.turns = turns
        self.burnInput = burnInput
        self.burnOutput = burnOutput
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.costUsd = costUsd
        self.exitCode = exitCode
        self.failed = failed
        self.duplicateReadFiles = duplicateReadFiles
        self.startedAt = startedAt
        self.durationMs = durationMs
    }

    private enum CodingKeys: String, CodingKey {
        case id, sourceKind, agent, model, turns
        case burnInput, burnOutput, cacheRead, cacheWrite, costUsd
        case exitCode, failed, duplicateReadFiles, startedAt, durationMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        sourceKind = container.tolerant(String.self, forKey: .sourceKind) ?? ""
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        model = container.tolerant(String.self, forKey: .model)
        turns = container.tolerant(Int.self, forKey: .turns) ?? 0
        burnInput = container.tolerant(Int.self, forKey: .burnInput) ?? 0
        burnOutput = container.tolerant(Int.self, forKey: .burnOutput) ?? 0
        cacheRead = container.tolerant(Int.self, forKey: .cacheRead) ?? 0
        cacheWrite = container.tolerant(Int.self, forKey: .cacheWrite) ?? 0
        costUsd = container.tolerant(Double.self, forKey: .costUsd)
        exitCode = container.tolerant(Int.self, forKey: .exitCode)
        failed = container.tolerant(Bool.self, forKey: .failed) ?? false
        duplicateReadFiles = container.tolerant([String].self, forKey: .duplicateReadFiles) ?? []
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        durationMs = container.tolerant(Double.self, forKey: .durationMs) ?? 0
    }
}

public struct TaskTurnPoint: Codable, Sendable, Equatable, Identifiable {
    public var id: Int { seq }

    public let seq: Int
    public let timestamp: Double
    public let model: String?
    public let burnInput: Int
    public let burnOutput: Int
    public let cacheRead: Int
    public let cacheWrite: Int
    public let contextSize: Int
    public let contextDelta: Int
    public let toolNames: [String]
    public let toolResultBytes: Int
    public let flags: [String]
    public let note: String?

    public init(
        seq: Int,
        timestamp: Double = 0,
        model: String? = nil,
        burnInput: Int = 0,
        burnOutput: Int = 0,
        cacheRead: Int = 0,
        cacheWrite: Int = 0,
        contextSize: Int = 0,
        contextDelta: Int = 0,
        toolNames: [String] = [],
        toolResultBytes: Int = 0,
        flags: [String] = [],
        note: String? = nil
    ) {
        self.seq = seq
        self.timestamp = timestamp
        self.model = model
        self.burnInput = burnInput
        self.burnOutput = burnOutput
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.contextSize = contextSize
        self.contextDelta = contextDelta
        self.toolNames = toolNames
        self.toolResultBytes = toolResultBytes
        self.flags = flags
        self.note = note
    }

    private enum CodingKeys: String, CodingKey {
        case seq, timestamp, model
        case burnInput, burnOutput, cacheRead, cacheWrite
        case contextSize, contextDelta, toolNames, toolResultBytes, flags, note
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        seq = container.tolerant(Int.self, forKey: .seq) ?? 0
        timestamp = container.tolerant(Double.self, forKey: .timestamp) ?? 0
        model = container.tolerant(String.self, forKey: .model)
        burnInput = container.tolerant(Int.self, forKey: .burnInput) ?? 0
        burnOutput = container.tolerant(Int.self, forKey: .burnOutput) ?? 0
        cacheRead = container.tolerant(Int.self, forKey: .cacheRead) ?? 0
        cacheWrite = container.tolerant(Int.self, forKey: .cacheWrite) ?? 0
        contextSize = container.tolerant(Int.self, forKey: .contextSize) ?? 0
        contextDelta = container.tolerant(Int.self, forKey: .contextDelta) ?? 0
        toolNames = container.tolerant([String].self, forKey: .toolNames) ?? []
        toolResultBytes = container.tolerant(Int.self, forKey: .toolResultBytes) ?? 0
        flags = container.tolerant([String].self, forKey: .flags) ?? []
        note = container.tolerant(String.self, forKey: .note)
    }
}

public struct TaskTopToolRow: Codable, Sendable, Equatable, Identifiable {
    public var id: String { tool }

    public let tool: String
    public let calls: Int
    public let avgBurnPerCall: Int
    public let totalResultBytes: Int

    public init(
        tool: String,
        calls: Int = 0,
        avgBurnPerCall: Int = 0,
        totalResultBytes: Int = 0
    ) {
        self.tool = tool
        self.calls = calls
        self.avgBurnPerCall = avgBurnPerCall
        self.totalResultBytes = totalResultBytes
    }

    private enum CodingKeys: String, CodingKey {
        case tool, calls, avgBurnPerCall, totalResultBytes
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        tool = container.tolerant(String.self, forKey: .tool) ?? ""
        calls = container.tolerant(Int.self, forKey: .calls) ?? 0
        avgBurnPerCall = container.tolerant(Int.self, forKey: .avgBurnPerCall)
            ?? container.tolerant(Double.self, forKey: .avgBurnPerCall).map { Int($0.rounded()) }
            ?? 0
        totalResultBytes = container.tolerant(Int.self, forKey: .totalResultBytes) ?? 0
    }
}

public struct TaskCostUnit: Codable, Sendable, Equatable, Identifiable {
    public var id: String { taskId }

    public let taskId: String
    public let sessionId: String
    public let agent: String
    public let projectKey: String?
    public let intentTitle: String
    public let startedAt: Double
    public let endedAt: Double
    public let durationMs: Double
    public let scale: String
    public let mutatedFiles: [String]
    public let verifiedPass: Bool
    public let turnCount: Int
    public let mainBurnInput: Int
    public let mainBurnOutput: Int
    public let mainCacheRead: Int
    public let mainCacheWrite: Int
    public let totalBurnInput: Int
    public let totalBurnOutput: Int
    public let totalCacheRead: Int
    public let totalCacheWrite: Int
    public let costUsd: Double?
    public let subagents: [TaskSubagentNode]
    public let subagentBurnTokens: Int
    public let failedSubagentCount: Int
    public let duplicateReadCount: Int
    public let estimatedWastedBurnTokens: Int
    public let actionableWastedBurnTokens: Int?
    public let cacheCliffBurnTokens: Int?
    public let wasteRatio: Double
    public let findings: [CostWasteFinding]
    public let topTools: [TaskTopToolRow]
    public let turnTimeline: [TaskTurnPoint]

    public init(
        taskId: String,
        sessionId: String = "",
        agent: String = "",
        projectKey: String? = nil,
        intentTitle: String = "",
        startedAt: Double = 0,
        endedAt: Double = 0,
        durationMs: Double = 0,
        scale: String = "S",
        mutatedFiles: [String] = [],
        verifiedPass: Bool = false,
        turnCount: Int = 0,
        mainBurnInput: Int = 0,
        mainBurnOutput: Int = 0,
        mainCacheRead: Int = 0,
        mainCacheWrite: Int = 0,
        totalBurnInput: Int = 0,
        totalBurnOutput: Int = 0,
        totalCacheRead: Int = 0,
        totalCacheWrite: Int = 0,
        costUsd: Double? = nil,
        subagents: [TaskSubagentNode] = [],
        subagentBurnTokens: Int = 0,
        failedSubagentCount: Int = 0,
        duplicateReadCount: Int = 0,
        estimatedWastedBurnTokens: Int = 0,
        actionableWastedBurnTokens: Int? = nil,
        cacheCliffBurnTokens: Int? = nil,
        wasteRatio: Double = 0,
        findings: [CostWasteFinding] = [],
        topTools: [TaskTopToolRow] = [],
        turnTimeline: [TaskTurnPoint] = []
    ) {
        self.taskId = taskId
        self.sessionId = sessionId
        self.agent = agent
        self.projectKey = projectKey
        self.intentTitle = intentTitle
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.durationMs = durationMs
        self.scale = scale
        self.mutatedFiles = mutatedFiles
        self.verifiedPass = verifiedPass
        self.turnCount = turnCount
        self.mainBurnInput = mainBurnInput
        self.mainBurnOutput = mainBurnOutput
        self.mainCacheRead = mainCacheRead
        self.mainCacheWrite = mainCacheWrite
        self.totalBurnInput = totalBurnInput
        self.totalBurnOutput = totalBurnOutput
        self.totalCacheRead = totalCacheRead
        self.totalCacheWrite = totalCacheWrite
        self.costUsd = costUsd
        self.subagents = subagents
        self.subagentBurnTokens = subagentBurnTokens
        self.failedSubagentCount = failedSubagentCount
        self.duplicateReadCount = duplicateReadCount
        self.estimatedWastedBurnTokens = estimatedWastedBurnTokens
        self.actionableWastedBurnTokens = actionableWastedBurnTokens
        self.cacheCliffBurnTokens = cacheCliffBurnTokens
        self.wasteRatio = wasteRatio
        self.findings = findings
        self.topTools = topTools
        self.turnTimeline = turnTimeline
    }

    private enum CodingKeys: String, CodingKey {
        case taskId, sessionId, agent, projectKey, intentTitle
        case startedAt, endedAt, durationMs, scale, mutatedFiles, verifiedPass, turnCount
        case mainBurnInput, mainBurnOutput, mainCacheRead, mainCacheWrite
        case totalBurnInput, totalBurnOutput, totalCacheRead, totalCacheWrite, costUsd
        case subagents, subagentBurnTokens, failedSubagentCount, duplicateReadCount
        case estimatedWastedBurnTokens, actionableWastedBurnTokens, cacheCliffBurnTokens, wasteRatio, findings, topTools, turnTimeline
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        taskId = container.tolerant(String.self, forKey: .taskId) ?? UUID().uuidString
        sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        projectKey = container.tolerant(String.self, forKey: .projectKey)
        intentTitle = container.tolerant(String.self, forKey: .intentTitle) ?? ""
        startedAt = container.tolerant(Double.self, forKey: .startedAt) ?? 0
        endedAt = container.tolerant(Double.self, forKey: .endedAt) ?? 0
        durationMs = container.tolerant(Double.self, forKey: .durationMs) ?? 0
        scale = container.tolerant(String.self, forKey: .scale) ?? "S"
        mutatedFiles = container.tolerant([String].self, forKey: .mutatedFiles) ?? []
        verifiedPass = container.tolerant(Bool.self, forKey: .verifiedPass) ?? false
        turnCount = container.tolerant(Int.self, forKey: .turnCount) ?? 0
        mainBurnInput = container.tolerant(Int.self, forKey: .mainBurnInput) ?? 0
        mainBurnOutput = container.tolerant(Int.self, forKey: .mainBurnOutput) ?? 0
        mainCacheRead = container.tolerant(Int.self, forKey: .mainCacheRead) ?? 0
        mainCacheWrite = container.tolerant(Int.self, forKey: .mainCacheWrite) ?? 0
        totalBurnInput = container.tolerant(Int.self, forKey: .totalBurnInput) ?? 0
        totalBurnOutput = container.tolerant(Int.self, forKey: .totalBurnOutput) ?? 0
        totalCacheRead = container.tolerant(Int.self, forKey: .totalCacheRead) ?? 0
        totalCacheWrite = container.tolerant(Int.self, forKey: .totalCacheWrite) ?? 0
        costUsd = container.tolerant(Double.self, forKey: .costUsd)
        subagents = container.tolerant([TaskSubagentNode].self, forKey: .subagents) ?? []
        subagentBurnTokens = container.tolerant(Int.self, forKey: .subagentBurnTokens) ?? 0
        failedSubagentCount = container.tolerant(Int.self, forKey: .failedSubagentCount) ?? 0
        duplicateReadCount = container.tolerant(Int.self, forKey: .duplicateReadCount) ?? 0
        estimatedWastedBurnTokens = container.tolerant(Int.self, forKey: .estimatedWastedBurnTokens) ?? 0
        actionableWastedBurnTokens = container.tolerant(Int.self, forKey: .actionableWastedBurnTokens)
        cacheCliffBurnTokens = container.tolerant(Int.self, forKey: .cacheCliffBurnTokens)
        wasteRatio = container.tolerant(Double.self, forKey: .wasteRatio) ?? 0
        findings = container.tolerant([CostWasteFinding].self, forKey: .findings) ?? []
        topTools = container.tolerant([TaskTopToolRow].self, forKey: .topTools) ?? []
        turnTimeline = container.tolerant([TaskTurnPoint].self, forKey: .turnTimeline) ?? []
    }
}

public struct BehaviorInsightCard: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let severity: String
    public let title: String
    public let evidence: String
    public let suggestion: String
    public let affectedTaskCount: Int
    public let estimatedSaveableBurnTokens: Int
    public let actionKind: String
    public let recommendedPlaybookId: String?
    public let sampleTaskIds: [String]

    public init(
        id: String,
        kind: String = "",
        severity: String = "medium",
        title: String = "",
        evidence: String = "",
        suggestion: String = "",
        affectedTaskCount: Int = 0,
        estimatedSaveableBurnTokens: Int = 0,
        actionKind: String = "habit_tip",
        recommendedPlaybookId: String? = nil,
        sampleTaskIds: [String] = []
    ) {
        self.id = id
        self.kind = kind
        self.severity = severity
        self.title = title
        self.evidence = evidence
        self.suggestion = suggestion
        self.affectedTaskCount = affectedTaskCount
        self.estimatedSaveableBurnTokens = estimatedSaveableBurnTokens
        self.actionKind = actionKind
        self.recommendedPlaybookId = recommendedPlaybookId
        self.sampleTaskIds = sampleTaskIds
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, severity, title, evidence, suggestion
        case affectedTaskCount, estimatedSaveableBurnTokens, actionKind
        case recommendedPlaybookId, sampleTaskIds
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        kind = container.tolerant(String.self, forKey: .kind) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "medium"
        title = container.tolerant(String.self, forKey: .title) ?? ""
        evidence = container.tolerant(String.self, forKey: .evidence) ?? ""
        suggestion = container.tolerant(String.self, forKey: .suggestion) ?? ""
        affectedTaskCount = container.tolerant(Int.self, forKey: .affectedTaskCount) ?? 0
        estimatedSaveableBurnTokens = container.tolerant(Int.self, forKey: .estimatedSaveableBurnTokens) ?? 0
        actionKind = container.tolerant(String.self, forKey: .actionKind) ?? "habit_tip"
        recommendedPlaybookId = container.tolerant(String.self, forKey: .recommendedPlaybookId)
        sampleTaskIds = container.tolerant([String].self, forKey: .sampleTaskIds) ?? []
    }
}

public struct EfficiencyGuardHitItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { hitId }
    public let hitId: String
    public let timestamp: Double
    public let agent: String
    public let projectKey: String?
    public let ruleId: String
    public let targetLabel: String
    public let actionLabel: String
    public let savedBytes: Int?
    public let estimatedSavedTokens: Int

    public init(
        hitId: String,
        timestamp: Double = 0,
        agent: String = "",
        projectKey: String? = nil,
        ruleId: String = "",
        targetLabel: String = "",
        actionLabel: String = "",
        savedBytes: Int? = nil,
        estimatedSavedTokens: Int = 0
    ) {
        self.hitId = hitId
        self.timestamp = timestamp
        self.agent = agent
        self.projectKey = projectKey
        self.ruleId = ruleId
        self.targetLabel = targetLabel
        self.actionLabel = actionLabel
        self.savedBytes = savedBytes
        self.estimatedSavedTokens = estimatedSavedTokens
    }

    private enum CodingKeys: String, CodingKey {
        case hitId, timestamp, agent, projectKey, ruleId, targetLabel, actionLabel, savedBytes, estimatedSavedTokens
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        hitId = container.tolerant(String.self, forKey: .hitId) ?? UUID().uuidString
        timestamp = container.tolerant(Double.self, forKey: .timestamp) ?? 0
        agent = container.tolerant(String.self, forKey: .agent) ?? ""
        projectKey = container.tolerant(String.self, forKey: .projectKey)
        ruleId = container.tolerant(String.self, forKey: .ruleId) ?? ""
        targetLabel = container.tolerant(String.self, forKey: .targetLabel) ?? ""
        actionLabel = container.tolerant(String.self, forKey: .actionLabel) ?? ""
        savedBytes = container.tolerant(Int.self, forKey: .savedBytes)
        estimatedSavedTokens = container.tolerant(Int.self, forKey: .estimatedSavedTokens) ?? 0
    }
}

public struct EfficiencyGuardScorecard: Codable, Sendable, Equatable {
    public let totalIntercepts: Int
    public let repeatLargeReadIntercepts: Int
    public let runawayCommandIntercepts: Int
    public let errorLoopBrakeIntercepts: Int
    public let coldCacheHandoffCount: Int
    public let savedReadBytes: Int
    public let estimatedSavedTokens: Int
    public let estimatedSavedMinutes: Double
    public let recentHits: [EfficiencyGuardHitItem]
    public let interactiveHangIntercepts: Int
    public let secretGuardIntercepts: Int
    public let worktreeClobberIntercepts: Int

    public init(
        totalIntercepts: Int = 0,
        repeatLargeReadIntercepts: Int = 0,
        runawayCommandIntercepts: Int = 0,
        errorLoopBrakeIntercepts: Int = 0,
        coldCacheHandoffCount: Int = 0,
        savedReadBytes: Int = 0,
        estimatedSavedTokens: Int = 0,
        estimatedSavedMinutes: Double = 0,
        recentHits: [EfficiencyGuardHitItem] = [],
        interactiveHangIntercepts: Int = 0,
        secretGuardIntercepts: Int = 0,
        worktreeClobberIntercepts: Int = 0
    ) {
        self.totalIntercepts = totalIntercepts
        self.repeatLargeReadIntercepts = repeatLargeReadIntercepts
        self.runawayCommandIntercepts = runawayCommandIntercepts
        self.errorLoopBrakeIntercepts = errorLoopBrakeIntercepts
        self.coldCacheHandoffCount = coldCacheHandoffCount
        self.savedReadBytes = savedReadBytes
        self.estimatedSavedTokens = estimatedSavedTokens
        self.estimatedSavedMinutes = estimatedSavedMinutes
        self.recentHits = recentHits
        self.interactiveHangIntercepts = interactiveHangIntercepts
        self.secretGuardIntercepts = secretGuardIntercepts
        self.worktreeClobberIntercepts = worktreeClobberIntercepts
    }

    private enum CodingKeys: String, CodingKey {
        case totalIntercepts, repeatLargeReadIntercepts, runawayCommandIntercepts
        case errorLoopBrakeIntercepts, coldCacheHandoffCount
        case savedReadBytes, estimatedSavedTokens, estimatedSavedMinutes, recentHits
        case interactiveHangIntercepts, secretGuardIntercepts, worktreeClobberIntercepts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalIntercepts = container.tolerant(Int.self, forKey: .totalIntercepts) ?? 0
        repeatLargeReadIntercepts = container.tolerant(Int.self, forKey: .repeatLargeReadIntercepts) ?? 0
        runawayCommandIntercepts = container.tolerant(Int.self, forKey: .runawayCommandIntercepts) ?? 0
        errorLoopBrakeIntercepts = container.tolerant(Int.self, forKey: .errorLoopBrakeIntercepts) ?? 0
        coldCacheHandoffCount = container.tolerant(Int.self, forKey: .coldCacheHandoffCount) ?? 0
        savedReadBytes = container.tolerant(Int.self, forKey: .savedReadBytes) ?? 0
        estimatedSavedTokens = container.tolerant(Int.self, forKey: .estimatedSavedTokens) ?? 0
        estimatedSavedMinutes = container.tolerant(Double.self, forKey: .estimatedSavedMinutes) ?? 0
        recentHits = container.tolerant([EfficiencyGuardHitItem].self, forKey: .recentHits) ?? []
        interactiveHangIntercepts = container.tolerant(Int.self, forKey: .interactiveHangIntercepts) ?? 0
        secretGuardIntercepts = container.tolerant(Int.self, forKey: .secretGuardIntercepts) ?? 0
        worktreeClobberIntercepts = container.tolerant(Int.self, forKey: .worktreeClobberIntercepts) ?? 0
    }
}

public struct EfficiencyGuardOpportunity: Codable, Sendable, Equatable, Identifiable {
    public var id: String { guardId }
    public let guardId: String // "repeat_large_read" | "runaway_command" | "cold_cache_alert"
    public let historicalCount: Int
    public let affectedTaskCount: Int
    public let estimatedSaveableTokens: Int
    public let sampleDetail: String?

    public init(
        guardId: String,
        historicalCount: Int = 0,
        affectedTaskCount: Int = 0,
        estimatedSaveableTokens: Int = 0,
        sampleDetail: String? = nil
    ) {
        self.guardId = guardId
        self.historicalCount = historicalCount
        self.affectedTaskCount = affectedTaskCount
        self.estimatedSaveableTokens = estimatedSaveableTokens
        self.sampleDetail = sampleDetail
    }

    private enum CodingKeys: String, CodingKey {
        case guardId, historicalCount, affectedTaskCount, estimatedSaveableTokens, sampleDetail
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        guardId = container.tolerant(String.self, forKey: .guardId) ?? ""
        historicalCount = container.tolerant(Int.self, forKey: .historicalCount) ?? 0
        affectedTaskCount = container.tolerant(Int.self, forKey: .affectedTaskCount) ?? 0
        estimatedSaveableTokens = container.tolerant(Int.self, forKey: .estimatedSaveableTokens) ?? 0
        sampleDetail = container.tolerant(String.self, forKey: .sampleDetail)
    }
}

public struct CostAuditSnapshot: Codable, Sendable, Equatable {
    public let status: CostAuditStatus
    public let days: Int
    public let updatedAt: Double
    public let totals: CostAuditTotals
    public let byAgent: [CostAuditAgentRow]
    public let behaviorInsights: [BehaviorInsightCard]
    public let topTasks: [TaskCostUnit]
    public let errorMessage: String?
    public let guardrailScorecard: EfficiencyGuardScorecard?
    public let guardrailOpportunities: [EfficiencyGuardOpportunity]?

    public init(
        status: CostAuditStatus = .idle,
        days: Int = 7,
        updatedAt: Double = 0,
        totals: CostAuditTotals = CostAuditTotals(),
        byAgent: [CostAuditAgentRow] = [],
        behaviorInsights: [BehaviorInsightCard] = [],
        topTasks: [TaskCostUnit] = [],
        errorMessage: String? = nil,
        guardrailScorecard: EfficiencyGuardScorecard? = nil,
        guardrailOpportunities: [EfficiencyGuardOpportunity]? = nil
    ) {
        self.status = status
        self.days = days
        self.updatedAt = updatedAt
        self.totals = totals
        self.byAgent = byAgent
        self.behaviorInsights = behaviorInsights
        self.topTasks = topTasks
        self.errorMessage = errorMessage
        self.guardrailScorecard = guardrailScorecard
        self.guardrailOpportunities = guardrailOpportunities
    }

    private enum CodingKeys: String, CodingKey {
        case status, days, updatedAt, totals, byAgent, behaviorInsights, topTasks, errorMessage
        case guardrailScorecard, guardrailOpportunities
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = container.tolerant(CostAuditStatus.self, forKey: .status) ?? .idle
        days = container.tolerant(Int.self, forKey: .days) ?? 7
        updatedAt = container.tolerant(Double.self, forKey: .updatedAt) ?? 0
        totals = container.tolerant(CostAuditTotals.self, forKey: .totals) ?? CostAuditTotals()
        byAgent = container.tolerant([CostAuditAgentRow].self, forKey: .byAgent) ?? []
        behaviorInsights = container.tolerant([BehaviorInsightCard].self, forKey: .behaviorInsights) ?? []
        topTasks = container.tolerant([TaskCostUnit].self, forKey: .topTasks) ?? []
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
        guardrailScorecard = container.tolerant(EfficiencyGuardScorecard.self, forKey: .guardrailScorecard)
        guardrailOpportunities = container.tolerant([EfficiencyGuardOpportunity].self, forKey: .guardrailOpportunities)
    }
}

// ============================================================================
// 统一外部模型接入与多协议路由（1:1 对齐 src/domain/llm-config.ts）
// ============================================================================

public enum LlmApiFormat: String, Codable, Sendable, Equatable, CaseIterable {
    case openaiCompletions = "openai-completions"
    case openaiResponses = "openai-responses"
    case anthropicMessages = "anthropic-messages"

    public var displayLabel: String {
        switch self {
        case .openaiCompletions: return "OpenAI Chat"
        case .openaiResponses: return "OpenAI Responses"
        case .anthropicMessages: return "Anthropic Messages"
        }
    }

    public var shortBadge: String {
        switch self {
        case .openaiCompletions: return "Chat"
        case .openaiResponses: return "Responses"
        case .anthropicMessages: return "Anthropic"
        }
    }

    public static func displayLabel(for raw: String) -> String {
        LlmApiFormat(rawValue: raw)?.displayLabel ?? raw
    }

    public static func shortBadge(for raw: String) -> String {
        LlmApiFormat(rawValue: raw)?.shortBadge ?? raw
    }
}

public enum LlmAuthHeaderMode: String, Codable, Sendable, Equatable, CaseIterable {
    case bearer
    case xApiKey = "x-api-key"
    case none

    public var displayLabel: String {
        switch self {
        case .bearer: return "Bearer"
        case .xApiKey: return "x-api-key"
        case .none: return "免鉴权"
        }
    }

    public static func displayLabel(for raw: String) -> String {
        LlmAuthHeaderMode(rawValue: raw)?.displayLabel ?? raw
    }
}

public struct LlmModelOption: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String?
    public let apiFormat: String?

    public var displayName: String {
        let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? id : trimmed
    }

    public init(id: String, name: String? = nil, apiFormat: String? = nil) {
        self.id = id
        self.name = name
        self.apiFormat = apiFormat
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, apiFormat
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? ""
        name = container.tolerant(String.self, forKey: .name)
        apiFormat = container.tolerant(String.self, forKey: .apiFormat)
    }
}

public struct LlmProviderPresetSpec: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let description: String
    public let apiFormat: String
    public let authHeaderMode: String
    public let defaultBaseUrl: String
    public let defaultModel: String
    public let suggestedModels: [String]
    public let envVarHint: String?
    public let docsHint: String?

    public init(
        id: String,
        label: String,
        description: String = "",
        apiFormat: String = LlmApiFormat.openaiCompletions.rawValue,
        authHeaderMode: String = LlmAuthHeaderMode.bearer.rawValue,
        defaultBaseUrl: String = "",
        defaultModel: String = "",
        suggestedModels: [String] = [],
        envVarHint: String? = nil,
        docsHint: String? = nil
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.apiFormat = apiFormat
        self.authHeaderMode = authHeaderMode
        self.defaultBaseUrl = defaultBaseUrl
        self.defaultModel = defaultModel
        self.suggestedModels = suggestedModels
        self.envVarHint = envVarHint
        self.docsHint = docsHint
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, description, apiFormat, authHeaderMode
        case defaultBaseUrl, defaultModel, suggestedModels, envVarHint, docsHint
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? "custom"
        label = container.tolerant(String.self, forKey: .label) ?? id
        description = container.tolerant(String.self, forKey: .description) ?? ""
        apiFormat = container.tolerant(String.self, forKey: .apiFormat) ?? LlmApiFormat.openaiCompletions.rawValue
        authHeaderMode = container.tolerant(String.self, forKey: .authHeaderMode) ?? LlmAuthHeaderMode.bearer.rawValue
        defaultBaseUrl = container.tolerant(String.self, forKey: .defaultBaseUrl) ?? ""
        defaultModel = container.tolerant(String.self, forKey: .defaultModel) ?? ""
        suggestedModels = container.tolerant([String].self, forKey: .suggestedModels) ?? []
        envVarHint = container.tolerant(String.self, forKey: .envVarHint)
        docsHint = container.tolerant(String.self, forKey: .docsHint)
    }
}

public struct LlmProviderProfileView: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let presetId: String?
    public let source: String
    public let sourceDetail: String
    public let apiFormat: String
    public let authHeaderMode: String
    public let baseUrl: String
    public let defaultModel: String
    public let models: [LlmModelOption]
    public let hasApiKey: Bool
    public let maskedApiKey: String?
    public let readOnly: Bool
    public let timeoutMs: Int?

    public var isAutoDiscovered: Bool {
        source != "vigil-config"
    }

    public var sourceBadgeLabel: String {
        switch source {
        case "vigil-config": return "自定义"
        case "pi-models-json": return "Pi 自动发现"
        case "claude-settings": return "Claude Code"
        case "cc-switch": return "CC Switch"
        case "codex-config": return "Codex"
        case "env": return "环境变量"
        default: return source
        }
    }

    public init(
        id: String,
        name: String,
        presetId: String? = nil,
        source: String = "vigil-config",
        sourceDetail: String = "",
        apiFormat: String = LlmApiFormat.openaiCompletions.rawValue,
        authHeaderMode: String = LlmAuthHeaderMode.bearer.rawValue,
        baseUrl: String = "",
        defaultModel: String = "",
        models: [LlmModelOption] = [],
        hasApiKey: Bool = false,
        maskedApiKey: String? = nil,
        readOnly: Bool = false,
        timeoutMs: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.presetId = presetId
        self.source = source
        self.sourceDetail = sourceDetail
        self.apiFormat = apiFormat
        self.authHeaderMode = authHeaderMode
        self.baseUrl = baseUrl
        self.defaultModel = defaultModel
        self.models = models
        self.hasApiKey = hasApiKey
        self.maskedApiKey = maskedApiKey
        self.readOnly = readOnly
        self.timeoutMs = timeoutMs
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, presetId, source, sourceDetail, apiFormat, authHeaderMode
        case baseUrl, defaultModel, models, hasApiKey, maskedApiKey, readOnly, timeoutMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = container.tolerant(String.self, forKey: .id) ?? UUID().uuidString
        name = container.tolerant(String.self, forKey: .name) ?? id
        presetId = container.tolerant(String.self, forKey: .presetId)
        source = container.tolerant(String.self, forKey: .source) ?? "vigil-config"
        sourceDetail = container.tolerant(String.self, forKey: .sourceDetail) ?? ""
        apiFormat = container.tolerant(String.self, forKey: .apiFormat) ?? LlmApiFormat.openaiCompletions.rawValue
        authHeaderMode = container.tolerant(String.self, forKey: .authHeaderMode) ?? LlmAuthHeaderMode.bearer.rawValue
        baseUrl = container.tolerant(String.self, forKey: .baseUrl) ?? ""
        defaultModel = container.tolerant(String.self, forKey: .defaultModel) ?? ""
        models = container.tolerant([LlmModelOption].self, forKey: .models) ?? []
        hasApiKey = container.tolerant(Bool.self, forKey: .hasApiKey) ?? false
        maskedApiKey = container.tolerant(String.self, forKey: .maskedApiKey)
        readOnly = container.tolerant(Bool.self, forKey: .readOnly) ?? false
        timeoutMs = container.tolerant(Int.self, forKey: .timeoutMs)
    }
}

public struct LlmRoleBinding: Codable, Sendable, Equatable {
    public let profileId: String
    public let model: String
    public let apiFormat: String?

    public init(profileId: String, model: String, apiFormat: String? = nil) {
        self.profileId = profileId
        self.model = model
        self.apiFormat = apiFormat
    }

    private enum CodingKeys: String, CodingKey {
        case profileId, model, apiFormat
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        profileId = container.tolerant(String.self, forKey: .profileId) ?? ""
        model = container.tolerant(String.self, forKey: .model) ?? ""
        apiFormat = container.tolerant(String.self, forKey: .apiFormat)
    }
}

public struct LlmActiveRoleView: Codable, Sendable, Equatable {
    public let profileId: String
    public let providerName: String
    public let model: String
    public let apiFormat: String
    public let authHeaderMode: String
    public let baseUrl: String
    public let source: String
    public let sourceDetail: String
    public let hasApiKey: Bool
    public let maskedApiKey: String?
    public let inheritsDiagnosis: Bool?

    public init(
        profileId: String,
        providerName: String,
        model: String,
        apiFormat: String = LlmApiFormat.openaiCompletions.rawValue,
        authHeaderMode: String = LlmAuthHeaderMode.bearer.rawValue,
        baseUrl: String = "",
        source: String = "vigil-config",
        sourceDetail: String = "",
        hasApiKey: Bool = false,
        maskedApiKey: String? = nil,
        inheritsDiagnosis: Bool? = nil
    ) {
        self.profileId = profileId
        self.providerName = providerName
        self.model = model
        self.apiFormat = apiFormat
        self.authHeaderMode = authHeaderMode
        self.baseUrl = baseUrl
        self.source = source
        self.sourceDetail = sourceDetail
        self.hasApiKey = hasApiKey
        self.maskedApiKey = maskedApiKey
        self.inheritsDiagnosis = inheritsDiagnosis
    }

    private enum CodingKeys: String, CodingKey {
        case profileId, providerName, model, apiFormat, authHeaderMode
        case baseUrl, source, sourceDetail, hasApiKey, maskedApiKey, inheritsDiagnosis
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        profileId = container.tolerant(String.self, forKey: .profileId) ?? ""
        providerName = container.tolerant(String.self, forKey: .providerName) ?? profileId
        model = container.tolerant(String.self, forKey: .model) ?? ""
        apiFormat = container.tolerant(String.self, forKey: .apiFormat) ?? LlmApiFormat.openaiCompletions.rawValue
        authHeaderMode = container.tolerant(String.self, forKey: .authHeaderMode) ?? LlmAuthHeaderMode.bearer.rawValue
        baseUrl = container.tolerant(String.self, forKey: .baseUrl) ?? ""
        source = container.tolerant(String.self, forKey: .source) ?? "vigil-config"
        sourceDetail = container.tolerant(String.self, forKey: .sourceDetail) ?? ""
        hasApiKey = container.tolerant(Bool.self, forKey: .hasApiKey) ?? false
        maskedApiKey = container.tolerant(String.self, forKey: .maskedApiKey)
        inheritsDiagnosis = container.tolerant(Bool.self, forKey: .inheritsDiagnosis)
    }
}

public struct LlmConfigSnapshot: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let dailyAutoDiagnoseLimit: Int?
    public let diagnosis: LlmRoleBinding?
    public let assetReview: LlmRoleBinding?
    public let activeDiagnosis: LlmActiveRoleView?
    public let activeAssetReview: LlmActiveRoleView?
    public let profiles: [LlmProviderProfileView]
    public let presets: [LlmProviderPresetSpec]
    public let configPath: String
    public let updatedAt: Double

    public var resolvedDailyAutoDiagnoseLimit: Int {
        min(500, max(0, dailyAutoDiagnoseLimit ?? 40))
    }

    public init(
        enabled: Bool = false,
        dailyAutoDiagnoseLimit: Int? = 40,
        diagnosis: LlmRoleBinding? = nil,
        assetReview: LlmRoleBinding? = nil,
        activeDiagnosis: LlmActiveRoleView? = nil,
        activeAssetReview: LlmActiveRoleView? = nil,
        profiles: [LlmProviderProfileView] = [],
        presets: [LlmProviderPresetSpec] = [],
        configPath: String = "~/.vigil/models.json",
        updatedAt: Double = 0
    ) {
        self.enabled = enabled
        self.dailyAutoDiagnoseLimit = dailyAutoDiagnoseLimit
        self.diagnosis = diagnosis
        self.assetReview = assetReview
        self.activeDiagnosis = activeDiagnosis
        self.activeAssetReview = activeAssetReview
        self.profiles = profiles
        self.presets = presets
        self.configPath = configPath
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case enabled, dailyAutoDiagnoseLimit, diagnosis, assetReview, activeDiagnosis, activeAssetReview
        case profiles, presets, configPath, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = container.tolerant(Bool.self, forKey: .enabled) ?? false
        dailyAutoDiagnoseLimit = container.tolerant(Int.self, forKey: .dailyAutoDiagnoseLimit) ?? 40
        diagnosis = container.tolerant(LlmRoleBinding.self, forKey: .diagnosis)
        assetReview = container.tolerant(LlmRoleBinding.self, forKey: .assetReview)
        activeDiagnosis = container.tolerant(LlmActiveRoleView.self, forKey: .activeDiagnosis)
        activeAssetReview = container.tolerant(LlmActiveRoleView.self, forKey: .activeAssetReview)
        profiles = container.tolerant([LlmProviderProfileView].self, forKey: .profiles) ?? []
        presets = container.tolerant([LlmProviderPresetSpec].self, forKey: .presets) ?? []
        configPath = container.tolerant(String.self, forKey: .configPath) ?? "~/.vigil/models.json"
        updatedAt = container.tolerant(Double.self, forKey: .updatedAt) ?? 0
    }
}

public struct LlmConfigSaveRequest: Codable, Sendable, Equatable {
    public let enabled: Bool?
    public let dailyAutoDiagnoseLimit: Int?
    public let diagnosis: LlmRoleBinding?
    public let assetReview: LlmRoleBinding?
    public let deleteProfileId: String?

    public init(
        enabled: Bool? = nil,
        dailyAutoDiagnoseLimit: Int? = nil,
        diagnosis: LlmRoleBinding? = nil,
        assetReview: LlmRoleBinding? = nil,
        deleteProfileId: String? = nil
    ) {
        self.enabled = enabled
        self.dailyAutoDiagnoseLimit = dailyAutoDiagnoseLimit
        self.diagnosis = diagnosis
        self.assetReview = assetReview
        self.deleteProfileId = deleteProfileId
    }

    private enum CodingKeys: String, CodingKey {
        case enabled, dailyAutoDiagnoseLimit, diagnosis, assetReview, deleteProfileId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = container.tolerant(Bool.self, forKey: .enabled)
        dailyAutoDiagnoseLimit = container.tolerant(Int.self, forKey: .dailyAutoDiagnoseLimit)
        diagnosis = container.tolerant(LlmRoleBinding.self, forKey: .diagnosis)
        assetReview = container.tolerant(LlmRoleBinding.self, forKey: .assetReview)
        deleteProfileId = container.tolerant(String.self, forKey: .deleteProfileId)
    }
}

public struct LlmConfigSaveResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let message: String
    public let savedProfileId: String?
    public let snapshot: LlmConfigSnapshot?

    public init(
        ok: Bool,
        message: String,
        savedProfileId: String? = nil,
        snapshot: LlmConfigSnapshot? = nil
    ) {
        self.ok = ok
        self.message = message
        self.savedProfileId = savedProfileId
        self.snapshot = snapshot
    }

    private enum CodingKeys: String, CodingKey {
        case ok, message, savedProfileId, snapshot
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        message = container.tolerant(String.self, forKey: .message) ?? ""
        savedProfileId = container.tolerant(String.self, forKey: .savedProfileId)
        snapshot = container.tolerant(LlmConfigSnapshot.self, forKey: .snapshot)
    }
}

public struct LlmConnectivityTestResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let latencyMs: Int
    public let resolvedEndpoint: String?
    public let apiFormat: String?
    public let model: String?
    public let httpStatus: Int?
    public let replyPreview: String?
    public let errorMessage: String?

    public init(
        ok: Bool,
        latencyMs: Int,
        resolvedEndpoint: String? = nil,
        apiFormat: String? = nil,
        model: String? = nil,
        httpStatus: Int? = nil,
        replyPreview: String? = nil,
        errorMessage: String? = nil
    ) {
        self.ok = ok
        self.latencyMs = latencyMs
        self.resolvedEndpoint = resolvedEndpoint
        self.apiFormat = apiFormat
        self.model = model
        self.httpStatus = httpStatus
        self.replyPreview = replyPreview
        self.errorMessage = errorMessage
    }

    private enum CodingKeys: String, CodingKey {
        case ok, latencyMs, resolvedEndpoint, apiFormat, model, httpStatus, replyPreview, errorMessage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        latencyMs = container.tolerant(Int.self, forKey: .latencyMs) ?? 0
        resolvedEndpoint = container.tolerant(String.self, forKey: .resolvedEndpoint)
        apiFormat = container.tolerant(String.self, forKey: .apiFormat)
        model = container.tolerant(String.self, forKey: .model)
        httpStatus = container.tolerant(Int.self, forKey: .httpStatus)
        replyPreview = container.tolerant(String.self, forKey: .replyPreview)
        errorMessage = container.tolerant(String.self, forKey: .errorMessage)
    }
}

/// 支持将 `[String: Any]`（含 `NSNull()`）无损编码为严格类型的 JSON（包括显式 `null`）。
public enum IpcJsonValue: Sendable, Equatable, Encodable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([IpcJsonValue])
    case object([String: IpcJsonValue])

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .double(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }

    public static func from(_ raw: Any) -> IpcJsonValue {
        if raw is NSNull {
            return .null
        }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return .bool(num.boolValue)
            }
            if let i = raw as? Int {
                return .int(i)
            }
            return .double(num.doubleValue)
        }
        if let b = raw as? Bool {
            return .bool(b)
        }
        if let i = raw as? Int {
            return .int(i)
        }
        if let d = raw as? Double {
            return .double(d)
        }
        if let s = raw as? String {
            return .string(s)
        }
        if let arr = raw as? [Any] {
            return .array(arr.map(from))
        }
        if let dict = raw as? [String: Any] {
            return .object(dict.mapValues(from))
        }
        return .string(String(describing: raw))
    }
}

// ============================================================================
// Project Deep Retrospective (单项目深度复盘)
// ============================================================================

public enum RetrospectiveItemCategory: String, Codable, Sendable, Equatable, CaseIterable {
    case troubleshootingPlaybook = "troubleshooting_playbook"
    case engineeringRedline = "engineering_redline"
    case executableSkill = "executable_skill"
    case hardGuard = "hard_guard"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = RetrospectiveItemCategory(rawValue: raw) ?? .engineeringRedline
    }

    public var label: String {
        switch self {
        case .troubleshootingPlaybook: return "排障手册"
        case .engineeringRedline: return "工程红线"
        case .executableSkill: return "可执行技能"
        case .hardGuard: return "拦截规则"
        }
    }
}

public enum RetrospectiveItemStatus: String, Codable, Sendable, Equatable {
    case pending
    case adopted
    case dismissed

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = RetrospectiveItemStatus(rawValue: raw) ?? .pending
    }

    public var label: String {
        switch self {
        case .pending: return "待处理"
        case .adopted: return "已采纳"
        case .dismissed: return "已忽略"
        }
    }
}

public enum RetrospectiveDecisionAction: String, Codable, Sendable, Equatable {
    case adopt
    case dismiss
}

public struct RetrospectiveProjectSummary: Codable, Sendable, Equatable, Identifiable {
    public var id: String { projectKey }

    public let projectKey: String
    public let projectName: String
    public let projectCwd: String?
    public let sessionCount: Int
    public let turnCount: Int
    public let debugEpisodeCount: Int
    public let correctionCount: Int
    public let hotspotFiles: [String]
    public let lastActiveAt: Double
    public let lastRetrospectiveAt: Double?
    public let pendingItemCount: Int
    public let adoptedItemCount: Int
    public let hasNewActivitySinceLastRun: Bool
    public let isGitRepo: Bool

    public init(
        projectKey: String = "",
        projectName: String = "",
        projectCwd: String? = nil,
        sessionCount: Int = 0,
        turnCount: Int = 0,
        debugEpisodeCount: Int = 0,
        correctionCount: Int = 0,
        hotspotFiles: [String] = [],
        lastActiveAt: Double = 0,
        lastRetrospectiveAt: Double? = nil,
        pendingItemCount: Int = 0,
        adoptedItemCount: Int = 0,
        hasNewActivitySinceLastRun: Bool = false,
        isGitRepo: Bool = false
    ) {
        self.projectKey = projectKey
        self.projectName = projectName
        self.projectCwd = projectCwd
        self.sessionCount = sessionCount
        self.turnCount = turnCount
        self.debugEpisodeCount = debugEpisodeCount
        self.correctionCount = correctionCount
        self.hotspotFiles = hotspotFiles
        self.lastActiveAt = lastActiveAt
        self.lastRetrospectiveAt = lastRetrospectiveAt
        self.pendingItemCount = pendingItemCount
        self.adoptedItemCount = adoptedItemCount
        self.hasNewActivitySinceLastRun = hasNewActivitySinceLastRun
        self.isGitRepo = isGitRepo
    }

    private enum CodingKeys: String, CodingKey {
        case projectKey, projectName, projectCwd, sessionCount, turnCount
        case debugEpisodeCount, correctionCount, hotspotFiles, lastActiveAt
        case lastRetrospectiveAt, pendingItemCount, adoptedItemCount
        case hasNewActivitySinceLastRun, isGitRepo
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        projectKey = container.tolerant(String.self, forKey: .projectKey) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        projectCwd = container.tolerant(String.self, forKey: .projectCwd)
        sessionCount = container.tolerant(Int.self, forKey: .sessionCount) ?? 0
        turnCount = container.tolerant(Int.self, forKey: .turnCount) ?? 0
        debugEpisodeCount = container.tolerant(Int.self, forKey: .debugEpisodeCount) ?? 0
        correctionCount = container.tolerant(Int.self, forKey: .correctionCount) ?? 0
        hotspotFiles = container.lossyArray(String.self, forKey: .hotspotFiles)
        lastActiveAt = container.tolerant(Double.self, forKey: .lastActiveAt) ?? 0
        lastRetrospectiveAt = container.tolerant(Double.self, forKey: .lastRetrospectiveAt)
        pendingItemCount = container.tolerant(Int.self, forKey: .pendingItemCount) ?? 0
        adoptedItemCount = container.tolerant(Int.self, forKey: .adoptedItemCount) ?? 0
        hasNewActivitySinceLastRun = container.tolerant(Bool.self, forKey: .hasNewActivitySinceLastRun) ?? false
        isGitRepo = container.tolerant(Bool.self, forKey: .isGitRepo) ?? false
    }
}

public struct RetrospectiveEvidenceRef: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(episodeId)-\(date)" }

    public let episodeId: String
    public let date: String
    public let summary: String

    public init(
        episodeId: String = "",
        date: String = "",
        summary: String = ""
    ) {
        self.episodeId = episodeId
        self.date = date
        self.summary = summary
    }

    private enum CodingKeys: String, CodingKey {
        case episodeId, date, summary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        episodeId = container.tolerant(String.self, forKey: .episodeId) ?? ""
        date = container.tolerant(String.self, forKey: .date) ?? ""
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
    }
}

public struct RetrospectiveDeliverableItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { itemId }

    public let itemId: String
    public let category: RetrospectiveItemCategory
    public let exportKind: String
    public let title: String
    public let problemStatement: String
    public let rootCause: String
    public let solutionBody: String
    public let antiPattern: String?
    public let affectedFiles: [String]
    public let impactSummary: String
    public let confidence: Double
    public let evidenceRefs: [RetrospectiveEvidenceRef]
    public let skillSteps: [String]?
    public let skillTriggerHint: String?
    public let guardKind: String?
    public let guardAction: String?
    public let guardPattern: String?
    public let guardFiles: [String]?
    public let blockedExample: String?
    public let allowedExample: String?
    public let status: RetrospectiveItemStatus
    public let adoptedAssetId: String?
    public let adoptedTargetPath: String?
    public let decidedAt: Double?

    public init(
        itemId: String = "",
        category: RetrospectiveItemCategory = .engineeringRedline,
        exportKind: String = "l1_rule",
        title: String = "",
        problemStatement: String = "",
        rootCause: String = "",
        solutionBody: String = "",
        antiPattern: String? = nil,
        affectedFiles: [String] = [],
        impactSummary: String = "",
        confidence: Double = 0,
        evidenceRefs: [RetrospectiveEvidenceRef] = [],
        skillSteps: [String]? = nil,
        skillTriggerHint: String? = nil,
        guardKind: String? = nil,
        guardAction: String? = nil,
        guardPattern: String? = nil,
        guardFiles: [String]? = nil,
        blockedExample: String? = nil,
        allowedExample: String? = nil,
        status: RetrospectiveItemStatus = .pending,
        adoptedAssetId: String? = nil,
        adoptedTargetPath: String? = nil,
        decidedAt: Double? = nil
    ) {
        self.itemId = itemId
        self.category = category
        self.exportKind = exportKind
        self.title = title
        self.problemStatement = problemStatement
        self.rootCause = rootCause
        self.solutionBody = solutionBody
        self.antiPattern = antiPattern
        self.affectedFiles = affectedFiles
        self.impactSummary = impactSummary
        self.confidence = confidence
        self.evidenceRefs = evidenceRefs
        self.skillSteps = skillSteps
        self.skillTriggerHint = skillTriggerHint
        self.guardKind = guardKind
        self.guardAction = guardAction
        self.guardPattern = guardPattern
        self.guardFiles = guardFiles
        self.blockedExample = blockedExample
        self.allowedExample = allowedExample
        self.status = status
        self.adoptedAssetId = adoptedAssetId
        self.adoptedTargetPath = adoptedTargetPath
        self.decidedAt = decidedAt
    }

    private enum CodingKeys: String, CodingKey {
        case itemId, category, exportKind, title, problemStatement, rootCause
        case solutionBody, antiPattern, affectedFiles, impactSummary, confidence
        case evidenceRefs, skillSteps, skillTriggerHint
        case guardKind, guardAction, guardPattern, guardFiles
        case blockedExample, allowedExample
        case status, adoptedAssetId, adoptedTargetPath, decidedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        itemId = container.tolerant(String.self, forKey: .itemId) ?? ""
        category = container.tolerant(RetrospectiveItemCategory.self, forKey: .category) ?? .engineeringRedline
        exportKind = container.tolerant(String.self, forKey: .exportKind) ?? "l1_rule"
        title = container.tolerant(String.self, forKey: .title) ?? ""
        problemStatement = container.tolerant(String.self, forKey: .problemStatement) ?? ""
        rootCause = container.tolerant(String.self, forKey: .rootCause) ?? ""
        solutionBody = container.tolerant(String.self, forKey: .solutionBody) ?? ""
        antiPattern = container.tolerant(String.self, forKey: .antiPattern)
        affectedFiles = container.lossyArray(String.self, forKey: .affectedFiles)
        impactSummary = container.tolerant(String.self, forKey: .impactSummary) ?? ""
        confidence = container.tolerant(Double.self, forKey: .confidence) ?? 0
        evidenceRefs = container.lossyArray(RetrospectiveEvidenceRef.self, forKey: .evidenceRefs)
        skillSteps = container.lossyOptionalArray(String.self, forKey: .skillSteps)
        skillTriggerHint = container.tolerant(String.self, forKey: .skillTriggerHint)
        guardKind = container.tolerant(String.self, forKey: .guardKind)
        guardAction = container.tolerant(String.self, forKey: .guardAction)
        guardPattern = container.tolerant(String.self, forKey: .guardPattern)
        guardFiles = container.lossyOptionalArray(String.self, forKey: .guardFiles)
        blockedExample = container.tolerant(String.self, forKey: .blockedExample)
        allowedExample = container.tolerant(String.self, forKey: .allowedExample)
        status = container.tolerant(RetrospectiveItemStatus.self, forKey: .status) ?? .pending
        adoptedAssetId = container.tolerant(String.self, forKey: .adoptedAssetId)
        adoptedTargetPath = container.tolerant(String.self, forKey: .adoptedTargetPath)
        decidedAt = container.tolerant(Double.self, forKey: .decidedAt)
    }
}

public struct ViolatedExistingRuleNote: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(sourceFile)|\(ruleExcerpt.prefix(32))" }

    public let ruleExcerpt: String
    public let sourceFile: String
    public let violationSummary: String
    public let suggestion: String

    public init(
        ruleExcerpt: String = "",
        sourceFile: String = "",
        violationSummary: String = "",
        suggestion: String = ""
    ) {
        self.ruleExcerpt = ruleExcerpt
        self.sourceFile = sourceFile
        self.violationSummary = violationSummary
        self.suggestion = suggestion
    }

    private enum CodingKeys: String, CodingKey {
        case ruleExcerpt, sourceFile, violationSummary, suggestion
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ruleExcerpt = container.tolerant(String.self, forKey: .ruleExcerpt) ?? ""
        sourceFile = container.tolerant(String.self, forKey: .sourceFile) ?? ""
        violationSummary = container.tolerant(String.self, forKey: .violationSummary) ?? ""
        suggestion = container.tolerant(String.self, forKey: .suggestion) ?? ""
    }
}

public struct RetrospectiveDossierStats: Codable, Sendable, Equatable {
    public let sessionCount: Int
    public let turnCount: Int
    public let debugEpisodeCount: Int
    public let correctionEpisodeCount: Int
    public let hotspotFileCount: Int

    public init(
        sessionCount: Int = 0,
        turnCount: Int = 0,
        debugEpisodeCount: Int = 0,
        correctionEpisodeCount: Int = 0,
        hotspotFileCount: Int = 0
    ) {
        self.sessionCount = sessionCount
        self.turnCount = turnCount
        self.debugEpisodeCount = debugEpisodeCount
        self.correctionEpisodeCount = correctionEpisodeCount
        self.hotspotFileCount = hotspotFileCount
    }

    private enum CodingKeys: String, CodingKey {
        case sessionCount, turnCount, debugEpisodeCount, correctionEpisodeCount, hotspotFileCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionCount = container.tolerant(Int.self, forKey: .sessionCount) ?? 0
        turnCount = container.tolerant(Int.self, forKey: .turnCount) ?? 0
        debugEpisodeCount = container.tolerant(Int.self, forKey: .debugEpisodeCount) ?? 0
        correctionEpisodeCount = container.tolerant(Int.self, forKey: .correctionEpisodeCount) ?? 0
        hotspotFileCount = container.tolerant(Int.self, forKey: .hotspotFileCount) ?? 0
    }
}

public struct RetrospectiveUsageSummary: Codable, Sendable, Equatable {
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int

    public init(
        promptTokens: Int = 0,
        completionTokens: Int = 0,
        totalTokens: Int = 0
    ) {
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.totalTokens = totalTokens
    }

    private enum CodingKeys: String, CodingKey {
        case promptTokens, completionTokens, totalTokens
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        promptTokens = container.tolerant(Int.self, forKey: .promptTokens) ?? 0
        completionTokens = container.tolerant(Int.self, forKey: .completionTokens) ?? 0
        totalTokens = container.tolerant(Int.self, forKey: .totalTokens) ?? 0
    }
}

public struct ProjectRetrospectiveReport: Codable, Sendable, Equatable, Identifiable {
    public var id: String { reportId }

    public let reportId: String
    public let projectKey: String
    public let projectName: String
    public let projectCwd: String?
    public let generatedAt: Double
    public let modelId: String
    public let dossierStats: RetrospectiveDossierStats
    public let executiveSummary: String
    public let recurringThemes: [String]
    public let items: [RetrospectiveDeliverableItem]
    public let violatedExistingRules: [ViolatedExistingRuleNote]
    public let filteredHallucinationCount: Int
    public let usage: RetrospectiveUsageSummary?

    public init(
        reportId: String = "",
        projectKey: String = "",
        projectName: String = "",
        projectCwd: String? = nil,
        generatedAt: Double = 0,
        modelId: String = "",
        dossierStats: RetrospectiveDossierStats = RetrospectiveDossierStats(),
        executiveSummary: String = "",
        recurringThemes: [String] = [],
        items: [RetrospectiveDeliverableItem] = [],
        violatedExistingRules: [ViolatedExistingRuleNote] = [],
        filteredHallucinationCount: Int = 0,
        usage: RetrospectiveUsageSummary? = nil
    ) {
        self.reportId = reportId
        self.projectKey = projectKey
        self.projectName = projectName
        self.projectCwd = projectCwd
        self.generatedAt = generatedAt
        self.modelId = modelId
        self.dossierStats = dossierStats
        self.executiveSummary = executiveSummary
        self.recurringThemes = recurringThemes
        self.items = items
        self.violatedExistingRules = violatedExistingRules
        self.filteredHallucinationCount = filteredHallucinationCount
        self.usage = usage
    }

    private enum CodingKeys: String, CodingKey {
        case reportId, projectKey, projectName, projectCwd, generatedAt, modelId
        case dossierStats, executiveSummary, recurringThemes, items
        case violatedExistingRules, filteredHallucinationCount, usage
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        reportId = container.tolerant(String.self, forKey: .reportId) ?? ""
        projectKey = container.tolerant(String.self, forKey: .projectKey) ?? ""
        projectName = container.tolerant(String.self, forKey: .projectName) ?? ""
        projectCwd = container.tolerant(String.self, forKey: .projectCwd)
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        modelId = container.tolerant(String.self, forKey: .modelId) ?? ""
        dossierStats = container.tolerant(RetrospectiveDossierStats.self, forKey: .dossierStats) ?? RetrospectiveDossierStats()
        executiveSummary = container.tolerant(String.self, forKey: .executiveSummary) ?? ""
        recurringThemes = container.lossyArray(String.self, forKey: .recurringThemes)
        items = container.lossyArray(RetrospectiveDeliverableItem.self, forKey: .items)
        violatedExistingRules = container.lossyArray(ViolatedExistingRuleNote.self, forKey: .violatedExistingRules)
        filteredHallucinationCount = container.tolerant(Int.self, forKey: .filteredHallucinationCount) ?? 0
        usage = container.tolerant(RetrospectiveUsageSummary.self, forKey: .usage)
    }

    /// 供 UI 一键「复制复盘报告」使用（纯中文排版，不含内部层级缩写）。
    public var markdownReport: String {
        var lines: [String] = []
        let displayProject = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        lines.append("# \(displayProject.isEmpty ? "项目" : displayProject) · 深度复盘报告")
        lines.append("")

        if let cwd = projectCwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
            lines.append("- **项目路径**：`\(cwd)`")
        }
        if generatedAt > 0 {
            let seconds = generatedAt > 10_000_000_000 ? generatedAt / 1000.0 : generatedAt
            let date = Date(timeIntervalSince1970: seconds)
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "zh_CN")
            formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
            lines.append("- **生成时间**：\(formatter.string(from: date))")
        }
        let trimmedModel = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedModel.isEmpty {
            lines.append("- **分析模型**：\(trimmedModel)")
        }
        lines.append(
            "- **数据覆盖**：\(dossierStats.sessionCount) 个会话 / \(dossierStats.turnCount) 轮对话 / \(dossierStats.debugEpisodeCount) 次排错 / \(dossierStats.correctionEpisodeCount) 次纠偏 / \(dossierStats.hotspotFileCount) 个热点文件"
        )
        if let usage {
            lines.append("- **Token 消耗**：总计 \(usage.totalTokens)（输入 \(usage.promptTokens) / 输出 \(usage.completionTokens)）")
        }
        if filteredHallucinationCount > 0 {
            lines.append("- **事实校验**：已过滤 \(filteredHallucinationCount) 条无证据支撑的建议")
        }

        let trimmedSummary = executiveSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedSummary.isEmpty {
            lines.append("")
            lines.append("## 执行摘要")
            lines.append("")
            lines.append(trimmedSummary)
        }

        let cleanThemes = recurringThemes
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !cleanThemes.isEmpty {
            lines.append("")
            lines.append("## 高频反复问题")
            lines.append("")
            for theme in cleanThemes {
                lines.append("- \(theme)")
            }
        }

        if !items.isEmpty {
            lines.append("")
            lines.append("## 沉淀产出建议（共 \(items.count) 项）")
            for (index, item) in items.enumerated() {
                let confidencePct = Int((max(0, min(1, item.confidence)) * 100).rounded())
                lines.append("")
                lines.append("### \(index + 1). [\(item.category.label)] \(item.title)（\(item.status.label) · 置信度 \(confidencePct)%）")
                if !item.problemStatement.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **问题描述**：\(item.problemStatement)")
                }
                if !item.rootCause.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **根因归因**：\(item.rootCause)")
                }
                if !item.solutionBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **改进方案**：\(item.solutionBody)")
                }
                if let anti = item.antiPattern?.trimmingCharacters(in: .whitespacesAndNewlines), !anti.isEmpty {
                    lines.append("- **反面示例**：\(anti)")
                }
                if !item.impactSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **预期收益**：\(item.impactSummary)")
                }
                if !item.affectedFiles.isEmpty {
                    let files = item.affectedFiles.map { "`\($0)`" }.joined(separator: "、")
                    lines.append("- **涉及文件**：\(files)")
                }
                if let hint = item.skillTriggerHint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
                    lines.append("- **触发时机**：\(hint)")
                }
                if let steps = item.skillSteps, !steps.isEmpty {
                    lines.append("- **执行步骤**：")
                    for (stepIdx, step) in steps.enumerated() {
                        lines.append("  \(stepIdx + 1). \(step)")
                    }
                }
                if let pattern = item.guardPattern?.trimmingCharacters(in: .whitespacesAndNewlines), !pattern.isEmpty {
                    let actionLabel: String
                    switch item.guardAction {
                    case "deny": actionLabel = "直接拦截"
                    case "confirm": actionLabel = "二次确认"
                    default: actionLabel = item.guardAction ?? "拦截校验"
                    }
                    let kindLabel: String
                    switch item.guardKind {
                    case "commandGuard": kindLabel = "命令门禁"
                    case "codeRule": kindLabel = "代码门禁"
                    default: kindLabel = item.guardKind ?? "规则门禁"
                    }
                    lines.append("- **门禁规则（\(kindLabel) · \(actionLabel)）**：`\(pattern)`")
                    if let gFiles = item.guardFiles, !gFiles.isEmpty {
                        lines.append("- **门禁范围**：\(gFiles.map { "`\($0)`" }.joined(separator: "、"))")
                    }
                    if let blocked = item.blockedExample?.trimmingCharacters(in: .whitespacesAndNewlines), !blocked.isEmpty {
                        lines.append("- **拦截示例**：`\(blocked)`")
                    }
                    if let allowed = item.allowedExample?.trimmingCharacters(in: .whitespacesAndNewlines), !allowed.isEmpty {
                        lines.append("- **放行示例**：`\(allowed)`")
                    }
                }
                if !item.evidenceRefs.isEmpty {
                    lines.append("- **证据溯源**：")
                    for ref in item.evidenceRefs {
                        let datePrefix = ref.date.isEmpty ? "" : "[\(ref.date)] "
                        lines.append("  - \(datePrefix)\(ref.episodeId)：\(ref.summary)")
                    }
                }
                if let targetPath = item.adoptedTargetPath?.trimmingCharacters(in: .whitespacesAndNewlines), !targetPath.isEmpty {
                    lines.append("- **落地位置**：`\(targetPath)`")
                }
            }
        }

        if !violatedExistingRules.isEmpty {
            lines.append("")
            lines.append("## 已有规则违背提醒")
            for (index, note) in violatedExistingRules.enumerated() {
                lines.append("")
                lines.append("### \(index + 1). 来源：`\(note.sourceFile)`")
                if !note.ruleExcerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **既有规范**：\(note.ruleExcerpt)")
                }
                if !note.violationSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **违背情况**：\(note.violationSummary)")
                }
                if !note.suggestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    lines.append("- **改进建议**：\(note.suggestion)")
                }
            }
        }

        return lines.joined(separator: "\n")
    }
}

public struct ProjectRetrospectiveSnapshot: Codable, Sendable, Equatable {
    public let projects: [RetrospectiveProjectSummary]
    public let reportsByProjectKey: [String: ProjectRetrospectiveReport]
    public let runningProjectKey: String?
    public let lastError: String?
    public let updatedAt: Double

    public init(
        projects: [RetrospectiveProjectSummary] = [],
        reportsByProjectKey: [String: ProjectRetrospectiveReport] = [:],
        runningProjectKey: String? = nil,
        lastError: String? = nil,
        updatedAt: Double = 0
    ) {
        self.projects = projects
        self.reportsByProjectKey = reportsByProjectKey
        self.runningProjectKey = runningProjectKey
        self.lastError = lastError
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case projects, reportsByProjectKey, runningProjectKey, lastError, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        projects = container.lossyArray(RetrospectiveProjectSummary.self, forKey: .projects)
        if let rawDict = try? container.decodeIfPresent(
            [String: LossyDecodableElement<ProjectRetrospectiveReport>].self,
            forKey: .reportsByProjectKey
        ) {
            reportsByProjectKey = rawDict.compactMapValues(\.value)
        } else {
            reportsByProjectKey = [:]
        }
        runningProjectKey = container.tolerant(String.self, forKey: .runningProjectKey)
        lastError = container.tolerant(String.self, forKey: .lastError)
        updatedAt = container.tolerant(Double.self, forKey: .updatedAt) ?? 0
    }
}

// ============================================================================
// Multi-Anchor Flight Recorder & Immune Graduation (Milestone 7)
// ============================================================================

/// 多锚点飞行记录仪快照触发时机（对齐 TS FlightAnchorKind）。
public enum FlightAnchorKind: String, Codable, Hashable, CaseIterable, Sendable {
    case waveStart = "wave_start"
    case preCompact = "pre_compact"
    case preSubagentMerge = "pre_subagent_merge"
    case preImmuneAction = "pre_immune_action"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = FlightAnchorKind(rawValue: raw) ?? .waveStart
    }

    public var label: String {
        switch self {
        case .waveStart: return "任务开始"
        case .preCompact: return "压缩前"
        case .preSubagentMerge: return "子任务合并前"
        case .preImmuneAction: return "异常拦截前"
        }
    }
}

/// 锚点覆盖的不可变事实事件区间（对齐 TS FlightAnchorFactRange）。
public struct FlightAnchorFactRange: Codable, Equatable, Sendable {
    public let fromFactId: String?
    public let toFactId: String?
    public let factCount: Int
    public let firstTimestamp: Double?
    public let lastTimestamp: Double?

    private enum CodingKeys: String, CodingKey {
        case fromFactId, toFactId, factCount, firstTimestamp, lastTimestamp
    }

    public init(
        fromFactId: String? = nil,
        toFactId: String? = nil,
        factCount: Int = 0,
        firstTimestamp: Double? = nil,
        lastTimestamp: Double? = nil
    ) {
        self.fromFactId = fromFactId
        self.toFactId = toFactId
        self.factCount = factCount
        self.firstTimestamp = firstTimestamp
        self.lastTimestamp = lastTimestamp
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        fromFactId = container.tolerant(String.self, forKey: .fromFactId)
        toFactId = container.tolerant(String.self, forKey: .toFactId)
        factCount = container.tolerant(Int.self, forKey: .factCount) ?? 0
        firstTimestamp = container.tolerant(Double.self, forKey: .firstTimestamp)
        lastTimestamp = container.tolerant(Double.self, forKey: .lastTimestamp)
    }
}

/// 锚点与相邻锚点或当前工作区之间的文件变更计数摘要（对齐 TS FlightAnchorDiffSummary）。
public struct FlightAnchorDiffSummary: Codable, Equatable, Sendable {
    public let changedFileCount: Int
    public let addedCount: Int
    public let modifiedCount: Int
    public let deletedCount: Int
    public let sampleFiles: [String]

    private enum CodingKeys: String, CodingKey {
        case changedFileCount, addedCount, modifiedCount, deletedCount, sampleFiles
    }

    public init(
        changedFileCount: Int = 0,
        addedCount: Int = 0,
        modifiedCount: Int = 0,
        deletedCount: Int = 0,
        sampleFiles: [String] = []
    ) {
        self.changedFileCount = changedFileCount
        self.addedCount = addedCount
        self.modifiedCount = modifiedCount
        self.deletedCount = deletedCount
        self.sampleFiles = sampleFiles
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        changedFileCount = container.tolerant(Int.self, forKey: .changedFileCount) ?? 0
        addedCount = container.tolerant(Int.self, forKey: .addedCount) ?? 0
        modifiedCount = container.tolerant(Int.self, forKey: .modifiedCount) ?? 0
        deletedCount = container.tolerant(Int.self, forKey: .deletedCount) ?? 0
        sampleFiles = container.tolerant([String].self, forKey: .sampleFiles) ?? []
    }
}

/// 锚点采集瞬间多 Agent 拓扑状态摘要（对齐 TS FlightAnchorTopologySummary）。
public struct FlightAnchorTopologySummary: Codable, Equatable, Sendable {
    public let totalNodes: Int
    public let runningNodes: Int
    public let blockedNodes: Int
    public let activeNodeLabels: [String]

    private enum CodingKeys: String, CodingKey {
        case totalNodes, runningNodes, blockedNodes, activeNodeLabels
    }

    public init(
        totalNodes: Int = 0,
        runningNodes: Int = 0,
        blockedNodes: Int = 0,
        activeNodeLabels: [String] = []
    ) {
        self.totalNodes = totalNodes
        self.runningNodes = runningNodes
        self.blockedNodes = blockedNodes
        self.activeNodeLabels = activeNodeLabels
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        totalNodes = container.tolerant(Int.self, forKey: .totalNodes) ?? 0
        runningNodes = container.tolerant(Int.self, forKey: .runningNodes) ?? 0
        blockedNodes = container.tolerant(Int.self, forKey: .blockedNodes) ?? 0
        activeNodeLabels = container.tolerant([String].self, forKey: .activeNodeLabels) ?? []
    }
}

/// 飞行记录仪时间线上的单个锚点条目（对齐 TS FlightAnchorEntry）。
public struct FlightAnchorEntry: Codable, Identifiable, Equatable, Sendable {
    public var id: String { checkpointId }

    public let checkpointId: String
    public let waveId: String
    public let sessionId: String?
    public let anchorKind: FlightAnchorKind
    public let label: String
    public let capturedAt: Double
    public let treeSha: String
    public let status: WaveCheckpointStatus
    public let noCodeDiff: Bool?
    public let canUndoRollback: Bool
    public let safetyCheckpointId: String?
    public let factRange: FlightAnchorFactRange?
    public let topologySummary: FlightAnchorTopologySummary?
    public let diffFromPrev: FlightAnchorDiffSummary?
    public let diffVsCurrent: FlightAnchorDiffSummary?

    private enum CodingKeys: String, CodingKey {
        case checkpointId, waveId, sessionId, anchorKind, label, capturedAt
        case treeSha, status, noCodeDiff, canUndoRollback, safetyCheckpointId
        case factRange, topologySummary, diffFromPrev, diffVsCurrent
    }

    public init(
        checkpointId: String,
        waveId: String,
        sessionId: String? = nil,
        anchorKind: FlightAnchorKind = .waveStart,
        label: String = "",
        capturedAt: Double = 0,
        treeSha: String = "",
        status: WaveCheckpointStatus = .ready,
        noCodeDiff: Bool? = nil,
        canUndoRollback: Bool = false,
        safetyCheckpointId: String? = nil,
        factRange: FlightAnchorFactRange? = nil,
        topologySummary: FlightAnchorTopologySummary? = nil,
        diffFromPrev: FlightAnchorDiffSummary? = nil,
        diffVsCurrent: FlightAnchorDiffSummary? = nil
    ) {
        self.checkpointId = checkpointId
        self.waveId = waveId
        self.sessionId = sessionId
        self.anchorKind = anchorKind
        self.label = label
        self.capturedAt = capturedAt
        self.treeSha = treeSha
        self.status = status
        self.noCodeDiff = noCodeDiff
        self.canUndoRollback = canUndoRollback
        self.safetyCheckpointId = safetyCheckpointId
        self.factRange = factRange
        self.topologySummary = topologySummary
        self.diffFromPrev = diffFromPrev
        self.diffVsCurrent = diffVsCurrent
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        checkpointId = container.tolerant(String.self, forKey: .checkpointId) ?? ""
        waveId = container.tolerant(String.self, forKey: .waveId) ?? ""
        sessionId = container.tolerant(String.self, forKey: .sessionId)
        anchorKind = container.tolerant(FlightAnchorKind.self, forKey: .anchorKind) ?? .waveStart
        label = container.tolerant(String.self, forKey: .label) ?? ""
        capturedAt = container.tolerant(Double.self, forKey: .capturedAt) ?? 0
        treeSha = container.tolerant(String.self, forKey: .treeSha) ?? ""
        status = container.tolerant(WaveCheckpointStatus.self, forKey: .status) ?? .unavailable
        noCodeDiff = container.tolerant(Bool.self, forKey: .noCodeDiff)
        canUndoRollback = container.tolerant(Bool.self, forKey: .canUndoRollback) ?? false
        safetyCheckpointId = container.tolerant(String.self, forKey: .safetyCheckpointId)
        factRange = container.tolerant(FlightAnchorFactRange.self, forKey: .factRange)
        topologySummary = container.tolerant(FlightAnchorTopologySummary.self, forKey: .topologySummary)
        diffFromPrev = container.tolerant(FlightAnchorDiffSummary.self, forKey: .diffFromPrev)
        diffVsCurrent = container.tolerant(FlightAnchorDiffSummary.self, forKey: .diffVsCurrent)
    }
}

/// 飞行记录仪时间线快照（对齐 TS FlightTimelineSnapshot）。
public struct FlightTimelineSnapshot: Codable, Equatable, Sendable {
    public let cwd: String
    public let repoRoot: String?
    public let waveId: String?
    public let sessionId: String?
    public let generatedAt: Double
    public let totalAnchors: Int
    public let anchors: [FlightAnchorEntry]
    public let latestRollbackAnchorId: String?

    private enum CodingKeys: String, CodingKey {
        case cwd, repoRoot, waveId, sessionId, generatedAt, totalAnchors
        case anchors, latestRollbackAnchorId
    }

    public init(
        cwd: String = "",
        repoRoot: String? = nil,
        waveId: String? = nil,
        sessionId: String? = nil,
        generatedAt: Double = 0,
        totalAnchors: Int = 0,
        anchors: [FlightAnchorEntry] = [],
        latestRollbackAnchorId: String? = nil
    ) {
        self.cwd = cwd
        self.repoRoot = repoRoot
        self.waveId = waveId
        self.sessionId = sessionId
        self.generatedAt = generatedAt
        self.totalAnchors = totalAnchors
        self.anchors = anchors
        self.latestRollbackAnchorId = latestRollbackAnchorId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        cwd = container.tolerant(String.self, forKey: .cwd) ?? ""
        repoRoot = container.tolerant(String.self, forKey: .repoRoot)
        waveId = container.tolerant(String.self, forKey: .waveId)
        sessionId = container.tolerant(String.self, forKey: .sessionId)
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        totalAnchors = container.tolerant(Int.self, forKey: .totalAnchors) ?? 0
        anchors = container.lossyArray(FlightAnchorEntry.self, forKey: .anchors)
        latestRollbackAnchorId = container.tolerant(String.self, forKey: .latestRollbackAnchorId)
    }
}

/// 锚点 Diff 中的单个文件变更（对齐 TS FlightAnchorDiffFile）。
public struct FlightAnchorDiffFile: Codable, Identifiable, Equatable, Sendable {
    public var id: String { path }

    public let path: String
    public let changeKind: String
    public let additions: Int
    public let deletions: Int
    public let patchPreview: String?

    private enum CodingKeys: String, CodingKey {
        case path, changeKind, additions, deletions, patchPreview
    }

    public init(
        path: String,
        changeKind: String = "modified",
        additions: Int = 0,
        deletions: Int = 0,
        patchPreview: String? = nil
    ) {
        self.path = path
        self.changeKind = changeKind
        self.additions = additions
        self.deletions = deletions
        self.patchPreview = patchPreview
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = container.tolerant(String.self, forKey: .path) ?? ""
        changeKind = container.tolerant(String.self, forKey: .changeKind) ?? "modified"
        additions = container.tolerant(Int.self, forKey: .additions) ?? 0
        deletions = container.tolerant(Int.self, forKey: .deletions) ?? 0
        patchPreview = container.tolerant(String.self, forKey: .patchPreview)
    }
}

/// 锚点 Diff 查询结果（对齐 TS FlightAnchorDiffResult）。
public struct FlightAnchorDiffResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let checkpointId: String
    public let compareTarget: String
    public let totalChangedFiles: Int
    public let files: [FlightAnchorDiffFile]
    public let truncated: Bool
    public let summary: String
    public let error: String?

    private enum CodingKeys: String, CodingKey {
        case ok, checkpointId, compareTarget, totalChangedFiles
        case files, truncated, summary, error
    }

    public init(
        ok: Bool = false,
        checkpointId: String = "",
        compareTarget: String = "working_tree",
        totalChangedFiles: Int = 0,
        files: [FlightAnchorDiffFile] = [],
        truncated: Bool = false,
        summary: String = "",
        error: String? = nil
    ) {
        self.ok = ok
        self.checkpointId = checkpointId
        self.compareTarget = compareTarget
        self.totalChangedFiles = totalChangedFiles
        self.files = files
        self.truncated = truncated
        self.summary = summary
        self.error = error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        checkpointId = container.tolerant(String.self, forKey: .checkpointId) ?? ""
        compareTarget = container.tolerant(String.self, forKey: .compareTarget) ?? "working_tree"
        totalChangedFiles = container.tolerant(Int.self, forKey: .totalChangedFiles) ?? 0
        files = container.lossyArray(FlightAnchorDiffFile.self, forKey: .files)
        truncated = container.tolerant(Bool.self, forKey: .truncated) ?? false
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        error = container.tolerant(String.self, forKey: .error)
    }
}

/// 回退至指定锚点的执行结果（对齐 TS WaveCheckpointRollbackResult）。
public struct WaveCheckpointRollbackResultDTO: Codable, Equatable, Sendable {
    public let ok: Bool
    public let status: String?
    public let code: String?
    public let checkpointId: String
    public let restoredFiles: [String]
    public let removedNewFiles: [String]
    public let skippedIgnoredFiles: [String]?
    public let safetyCheckpointId: String?
    public let peerConflictPaths: [String]?
    public let safeRollbackPaths: [String]?
    public let bashUntrackedPaths: [String]?
    public let summary: String
    public let error: String?

    private enum CodingKeys: String, CodingKey {
        case ok, status, code, checkpointId, restoredFiles, removedNewFiles
        case skippedIgnoredFiles, safetyCheckpointId
        case peerConflictPaths, safeRollbackPaths, bashUntrackedPaths
        case summary, error
    }

    public init(
        ok: Bool,
        checkpointId: String,
        restoredFiles: [String] = [],
        removedNewFiles: [String] = [],
        skippedIgnoredFiles: [String]? = nil,
        safetyCheckpointId: String? = nil,
        summary: String = "",
        error: String? = nil,
        status: String? = nil,
        code: String? = nil,
        peerConflictPaths: [String]? = nil,
        safeRollbackPaths: [String]? = nil,
        bashUntrackedPaths: [String]? = nil
    ) {
        self.ok = ok
        self.status = status
        self.code = code
        self.checkpointId = checkpointId
        self.restoredFiles = restoredFiles
        self.removedNewFiles = removedNewFiles
        self.skippedIgnoredFiles = skippedIgnoredFiles
        self.safetyCheckpointId = safetyCheckpointId
        self.peerConflictPaths = peerConflictPaths
        self.safeRollbackPaths = safeRollbackPaths
        self.bashUntrackedPaths = bashUntrackedPaths
        self.summary = summary
        self.error = error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        status = container.tolerant(String.self, forKey: .status)
        code = container.tolerant(String.self, forKey: .code)
        checkpointId = container.tolerant(String.self, forKey: .checkpointId) ?? ""
        restoredFiles = container.tolerant([String].self, forKey: .restoredFiles) ?? []
        removedNewFiles = container.tolerant([String].self, forKey: .removedNewFiles) ?? []
        skippedIgnoredFiles = container.tolerant([String].self, forKey: .skippedIgnoredFiles)
        safetyCheckpointId = container.tolerant(String.self, forKey: .safetyCheckpointId)
        peerConflictPaths = container.tolerant([String].self, forKey: .peerConflictPaths)
        safeRollbackPaths = container.tolerant([String].self, forKey: .safeRollbackPaths)
        bashUntrackedPaths = container.tolerant([String].self, forKey: .bashUntrackedPaths)
        summary = container.tolerant(String.self, forKey: .summary) ?? ""
        error = container.tolerant(String.self, forKey: .error)
    }
}

/// 免疫规则运行模式（对齐 TS ImmuneRuleExecutionMode）。
public enum ImmuneRuleExecutionMode: String, Codable, Hashable, CaseIterable, Sendable {
    case shadow = "shadow"
    case softBlock = "soft_block"

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ImmuneRuleExecutionMode(rawValue: raw) ?? .shadow
    }

    public var label: String {
        switch self {
        case .shadow: return "仅记录"
        case .softBlock: return "开启拦截"
        }
    }
}

/// 支持从 Shadow 晋升为 Soft-Block 的免疫规则标识（对齐 TS GraduatableImmuneRuleId）。
public enum GraduatableImmuneRuleId: String, Codable, Hashable, CaseIterable, Sendable {
    case shadowLoopBreaker = "shadow_loop_breaker"
    case shadowUnverifiedStop = "shadow_unverified_stop"
    case shadowEvidenceTamper = "shadow_evidence_tamper"
    case shadowChecklistIncomplete = "shadow_checklist_incomplete"
    case shadowCodeRedlineStop = "shadow_code_redline_stop"

    public var displayTitle: String {
        switch self {
        case .shadowLoopBreaker: return "重复报错死循环刹车"
        case .shadowUnverifiedStop: return "未跑验证禁止收工"
        case .shadowEvidenceTamper: return "防作弊与裁判防篡改"
        case .shadowChecklistIncomplete: return "清单完备性闸门"
        case .shadowCodeRedlineStop: return "代码红线未清提醒"
        }
    }
}

/// 可毕业免疫规则的运行模式映射表（对齐 TS ImmuneRuleModeMap）。
public struct ImmuneRuleModeMapDTO: Codable, Equatable, Sendable {
    public var shadowLoopBreaker: ImmuneRuleExecutionMode
    public var shadowUnverifiedStop: ImmuneRuleExecutionMode
    public var shadowEvidenceTamper: ImmuneRuleExecutionMode
    public var shadowChecklistIncomplete: ImmuneRuleExecutionMode
    public var shadowCodeRedlineStop: ImmuneRuleExecutionMode

    public static let `default` = ImmuneRuleModeMapDTO()
    public static let allShadow = ImmuneRuleModeMapDTO(
        shadowLoopBreaker: .shadow,
        shadowUnverifiedStop: .shadow,
        shadowEvidenceTamper: .shadow,
        shadowChecklistIncomplete: .shadow,
        shadowCodeRedlineStop: .shadow
    )

    private enum CodingKeys: String, CodingKey {
        case shadowLoopBreaker = "shadow_loop_breaker"
        case shadowUnverifiedStop = "shadow_unverified_stop"
        case shadowEvidenceTamper = "shadow_evidence_tamper"
        case shadowChecklistIncomplete = "shadow_checklist_incomplete"
        case shadowCodeRedlineStop = "shadow_code_redline_stop"
    }

    public init(
        shadowLoopBreaker: ImmuneRuleExecutionMode = .softBlock,
        shadowUnverifiedStop: ImmuneRuleExecutionMode = .shadow,
        shadowEvidenceTamper: ImmuneRuleExecutionMode = .softBlock,
        shadowChecklistIncomplete: ImmuneRuleExecutionMode = .shadow,
        shadowCodeRedlineStop: ImmuneRuleExecutionMode = .shadow
    ) {
        self.shadowLoopBreaker = shadowLoopBreaker
        self.shadowUnverifiedStop = shadowUnverifiedStop
        self.shadowEvidenceTamper = shadowEvidenceTamper
        self.shadowChecklistIncomplete = shadowChecklistIncomplete
        self.shadowCodeRedlineStop = shadowCodeRedlineStop
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        shadowLoopBreaker = container.tolerant(ImmuneRuleExecutionMode.self, forKey: .shadowLoopBreaker) ?? .softBlock
        shadowUnverifiedStop = container.tolerant(ImmuneRuleExecutionMode.self, forKey: .shadowUnverifiedStop) ?? .shadow
        shadowEvidenceTamper = container.tolerant(ImmuneRuleExecutionMode.self, forKey: .shadowEvidenceTamper) ?? .softBlock
        shadowChecklistIncomplete = container.tolerant(ImmuneRuleExecutionMode.self, forKey: .shadowChecklistIncomplete) ?? .shadow
        shadowCodeRedlineStop = container.tolerant(ImmuneRuleExecutionMode.self, forKey: .shadowCodeRedlineStop) ?? .shadow
    }

    public init(fromWireObject dict: [String: Any]) {
        func mode(for key: String, fallback: ImmuneRuleExecutionMode) -> ImmuneRuleExecutionMode {
            guard let raw = dict[key] as? String,
                  let parsed = ImmuneRuleExecutionMode(rawValue: raw) else {
                return fallback
            }
            return parsed
        }
        self.init(
            shadowLoopBreaker: mode(for: GraduatableImmuneRuleId.shadowLoopBreaker.rawValue, fallback: .softBlock),
            shadowUnverifiedStop: mode(for: GraduatableImmuneRuleId.shadowUnverifiedStop.rawValue, fallback: .shadow),
            shadowEvidenceTamper: mode(for: GraduatableImmuneRuleId.shadowEvidenceTamper.rawValue, fallback: .softBlock),
            shadowChecklistIncomplete: mode(for: GraduatableImmuneRuleId.shadowChecklistIncomplete.rawValue, fallback: .shadow),
            shadowCodeRedlineStop: mode(for: GraduatableImmuneRuleId.shadowCodeRedlineStop.rawValue, fallback: .shadow)
        )
    }

    public subscript(ruleId: GraduatableImmuneRuleId) -> ImmuneRuleExecutionMode {
        get {
            switch ruleId {
            case .shadowLoopBreaker: return shadowLoopBreaker
            case .shadowUnverifiedStop: return shadowUnverifiedStop
            case .shadowEvidenceTamper: return shadowEvidenceTamper
            case .shadowChecklistIncomplete: return shadowChecklistIncomplete
            case .shadowCodeRedlineStop: return shadowCodeRedlineStop
            }
        }
        set {
            switch ruleId {
            case .shadowLoopBreaker: shadowLoopBreaker = newValue
            case .shadowUnverifiedStop: shadowUnverifiedStop = newValue
            case .shadowEvidenceTamper: shadowEvidenceTamper = newValue
            case .shadowChecklistIncomplete: shadowChecklistIncomplete = newValue
            case .shadowCodeRedlineStop: shadowCodeRedlineStop = newValue
            }
        }
    }

    public func toWireDictionary() -> [String: String] {
        [
            GraduatableImmuneRuleId.shadowLoopBreaker.rawValue: shadowLoopBreaker.rawValue,
            GraduatableImmuneRuleId.shadowUnverifiedStop.rawValue: shadowUnverifiedStop.rawValue,
            GraduatableImmuneRuleId.shadowEvidenceTamper.rawValue: shadowEvidenceTamper.rawValue,
            GraduatableImmuneRuleId.shadowChecklistIncomplete.rawValue: shadowChecklistIncomplete.rawValue,
            GraduatableImmuneRuleId.shadowCodeRedlineStop.rawValue: shadowCodeRedlineStop.rawValue,
        ]
    }
}

/// 单条免疫规则的反事实审计统计（对齐 TS ImmuneRuleAuditStats）。
public struct ImmuneRuleAuditStatsDTO: Codable, Equatable, Identifiable, Sendable {
    public var id: String { ruleId }

    public let ruleId: String
    public let category: String
    public let totalHits: Int
    public let confirmedWaste: Int
    public let selfRecovered: Int
    public let inconclusive: Int
    public let pending: Int
    public let helpfulFeedback: Int
    public let falsePositiveFeedback: Int
    public let precisionRate: Double?
    public let falsePositiveRate: Double?
    public let readyForGraduation: Bool
    public let totalEstimatedSavedMs: Double
    public let executionMode: ImmuneRuleExecutionMode?
    public let graduationGapReason: String?

    public var graduatableRuleId: GraduatableImmuneRuleId? {
        GraduatableImmuneRuleId(rawValue: ruleId)
    }

    private enum CodingKeys: String, CodingKey {
        case ruleId, category, totalHits, confirmedWaste, selfRecovered, inconclusive, pending
        case helpfulFeedback, falsePositiveFeedback, precisionRate, falsePositiveRate
        case readyForGraduation, totalEstimatedSavedMs, executionMode, graduationGapReason
    }

    public init(
        ruleId: String = "",
        category: String = "",
        totalHits: Int = 0,
        confirmedWaste: Int = 0,
        selfRecovered: Int = 0,
        inconclusive: Int = 0,
        pending: Int = 0,
        helpfulFeedback: Int = 0,
        falsePositiveFeedback: Int = 0,
        precisionRate: Double? = nil,
        falsePositiveRate: Double? = nil,
        readyForGraduation: Bool = false,
        totalEstimatedSavedMs: Double = 0,
        executionMode: ImmuneRuleExecutionMode? = nil,
        graduationGapReason: String? = nil
    ) {
        self.ruleId = ruleId
        self.category = category
        self.totalHits = totalHits
        self.confirmedWaste = confirmedWaste
        self.selfRecovered = selfRecovered
        self.inconclusive = inconclusive
        self.pending = pending
        self.helpfulFeedback = helpfulFeedback
        self.falsePositiveFeedback = falsePositiveFeedback
        self.precisionRate = precisionRate
        self.falsePositiveRate = falsePositiveRate
        self.readyForGraduation = readyForGraduation
        self.totalEstimatedSavedMs = totalEstimatedSavedMs
        self.executionMode = executionMode
        self.graduationGapReason = graduationGapReason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ruleId = container.tolerant(String.self, forKey: .ruleId) ?? ""
        category = container.tolerant(String.self, forKey: .category) ?? ""
        totalHits = container.tolerant(Int.self, forKey: .totalHits) ?? 0
        confirmedWaste = container.tolerant(Int.self, forKey: .confirmedWaste) ?? 0
        selfRecovered = container.tolerant(Int.self, forKey: .selfRecovered) ?? 0
        inconclusive = container.tolerant(Int.self, forKey: .inconclusive) ?? 0
        pending = container.tolerant(Int.self, forKey: .pending) ?? 0
        helpfulFeedback = container.tolerant(Int.self, forKey: .helpfulFeedback) ?? 0
        falsePositiveFeedback = container.tolerant(Int.self, forKey: .falsePositiveFeedback) ?? 0
        precisionRate = container.tolerant(Double.self, forKey: .precisionRate)
        falsePositiveRate = container.tolerant(Double.self, forKey: .falsePositiveRate)
        readyForGraduation = container.tolerant(Bool.self, forKey: .readyForGraduation) ?? false
        totalEstimatedSavedMs = container.tolerant(Double.self, forKey: .totalEstimatedSavedMs) ?? 0
        executionMode = container.tolerant(ImmuneRuleExecutionMode.self, forKey: .executionMode)
        graduationGapReason = container.tolerant(String.self, forKey: .graduationGapReason)
    }
}

/// 免疫追溯聚合审计快照（对齐 TS ImmuneAuditSummarySnapshot）。
public struct ImmuneAuditSummarySnapshotDTO: Codable, Equatable, Sendable {
    public let generatedAt: Double
    public let sinceMs: Double?
    public let totalTraces: Int
    public let rules: [ImmuneRuleAuditStatsDTO]
    public let activeModes: ImmuneRuleModeMapDTO?

    private enum CodingKeys: String, CodingKey {
        case generatedAt, sinceMs, totalTraces, rules, activeModes
    }

    public init(
        generatedAt: Double = 0,
        sinceMs: Double? = nil,
        totalTraces: Int = 0,
        rules: [ImmuneRuleAuditStatsDTO] = [],
        activeModes: ImmuneRuleModeMapDTO? = nil
    ) {
        self.generatedAt = generatedAt
        self.sinceMs = sinceMs
        self.totalTraces = totalTraces
        self.rules = rules
        self.activeModes = activeModes
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = container.tolerant(Double.self, forKey: .generatedAt) ?? 0
        sinceMs = container.tolerant(Double.self, forKey: .sinceMs)
        totalTraces = container.tolerant(Int.self, forKey: .totalTraces) ?? 0
        rules = container.lossyArray(ImmuneRuleAuditStatsDTO.self, forKey: .rules)
        activeModes = container.tolerant(ImmuneRuleModeMapDTO.self, forKey: .activeModes)
    }
}

// ============================================================================
// Side-Channel /btw Ask DTOs & Ephemeral UI State
// ============================================================================

public struct BtwEphemeralTurnDTO: Codable, Hashable, Sendable, Identifiable {
    public let question: String
    public let answer: String
    public let createdAt: Int64
    public let modelLabel: String?

    public var id: String { "\(createdAt)|\(question)|\(answer.count)" }

    private enum CodingKeys: String, CodingKey {
        case question, answer, createdAt, modelLabel
    }

    public init(
        question: String,
        answer: String,
        createdAt: Int64,
        modelLabel: String? = nil
    ) {
        self.question = question
        self.answer = answer
        self.createdAt = createdAt
        self.modelLabel = modelLabel
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        question = container.tolerant(String.self, forKey: .question) ?? ""
        answer = container.tolerant(String.self, forKey: .answer) ?? ""
        createdAt = container.tolerant(Int64.self, forKey: .createdAt)
            ?? container.tolerant(Double.self, forKey: .createdAt).map(Int64.init)
            ?? 0
        modelLabel = container.tolerant(String.self, forKey: .modelLabel)
    }
}

public struct BtwAskUsageDTO: Codable, Hashable, Sendable {
    public let promptTokens: Int
    public let completionTokens: Int
    public let cacheHitTokens: Int?

    private enum CodingKeys: String, CodingKey {
        case promptTokens, completionTokens, cacheHitTokens
    }

    public init(
        promptTokens: Int,
        completionTokens: Int,
        cacheHitTokens: Int? = nil
    ) {
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.cacheHitTokens = cacheHitTokens
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        promptTokens = container.tolerant(Int.self, forKey: .promptTokens) ?? 0
        completionTokens = container.tolerant(Int.self, forKey: .completionTokens) ?? 0
        cacheHitTokens = container.tolerant(Int.self, forKey: .cacheHitTokens)
    }
}

public struct BtwAskResultDTO: Codable, Hashable, Sendable {
    public let requestId: String
    public let waveId: String
    public let ok: Bool
    public let answer: String?
    public let channel: String?
    public let modelLabel: String?
    public let source: String?
    public let latencyMs: Int?
    public let usage: BtwAskUsageDTO?
    public let errorCode: String?
    public let userMessage: String?
    public let fallbackPrompt: String?
    public let redactedCount: Int?

    private enum CodingKeys: String, CodingKey {
        case requestId, waveId, ok, answer, channel, modelLabel, source
        case latencyMs, usage, errorCode, userMessage, fallbackPrompt, redactedCount
    }

    public init(
        requestId: String,
        waveId: String,
        ok: Bool,
        answer: String? = nil,
        channel: String? = nil,
        modelLabel: String? = nil,
        source: String? = nil,
        latencyMs: Int? = nil,
        usage: BtwAskUsageDTO? = nil,
        errorCode: String? = nil,
        userMessage: String? = nil,
        fallbackPrompt: String? = nil,
        redactedCount: Int? = nil
    ) {
        self.requestId = requestId
        self.waveId = waveId
        self.ok = ok
        self.answer = answer
        self.channel = channel
        self.modelLabel = modelLabel
        self.source = source
        self.latencyMs = latencyMs
        self.usage = usage
        self.errorCode = errorCode
        self.userMessage = userMessage
        self.fallbackPrompt = fallbackPrompt
        self.redactedCount = redactedCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
        waveId = container.tolerant(String.self, forKey: .waveId) ?? ""
        ok = container.tolerant(Bool.self, forKey: .ok) ?? false
        answer = container.tolerant(String.self, forKey: .answer)
        channel = container.tolerant(String.self, forKey: .channel)
        modelLabel = container.tolerant(String.self, forKey: .modelLabel)
        source = container.tolerant(String.self, forKey: .source)
        latencyMs = container.tolerant(Int.self, forKey: .latencyMs)
            ?? container.tolerant(Double.self, forKey: .latencyMs).map(Int.init)
        usage = container.tolerant(BtwAskUsageDTO.self, forKey: .usage)
        errorCode = container.tolerant(String.self, forKey: .errorCode)
        userMessage = container.tolerant(String.self, forKey: .userMessage)
        fallbackPrompt = container.tolerant(String.self, forKey: .fallbackPrompt)
        redactedCount = container.tolerant(Int.self, forKey: .redactedCount)
    }
}

public enum BtwSessionPhase: Equatable, Sendable {
    case idle
    case asking
    case streaming
    case done
    case fallback
    case failed
}

public struct BtwWaveSessionState: Equatable, Sendable {
    public let waveId: String
    public var activeRequestId: String?
    public var phase: BtwSessionPhase
    public var currentQuestion: String
    public var streamingAnswer: String
    public var lastSeq: Int
    public var turns: [BtwEphemeralTurnDTO]
    public var modelLabel: String?
    public var source: String?
    public var latencyMs: Int?
    public var usage: BtwAskUsageDTO?
    public var redactedCount: Int
    public var errorCode: String?
    public var userMessage: String?
    public var fallbackPrompt: String?

    public var isVisible: Bool { phase != .idle || !turns.isEmpty }
    public var isInFlight: Bool { phase == .asking || phase == .streaming }

    public init(
        waveId: String,
        activeRequestId: String? = nil,
        phase: BtwSessionPhase = .idle,
        currentQuestion: String = "",
        streamingAnswer: String = "",
        lastSeq: Int = 0,
        turns: [BtwEphemeralTurnDTO] = [],
        modelLabel: String? = nil,
        source: String? = nil,
        latencyMs: Int? = nil,
        usage: BtwAskUsageDTO? = nil,
        redactedCount: Int = 0,
        errorCode: String? = nil,
        userMessage: String? = nil,
        fallbackPrompt: String? = nil
    ) {
        self.waveId = waveId
        self.activeRequestId = activeRequestId
        self.phase = phase
        self.currentQuestion = currentQuestion
        self.streamingAnswer = streamingAnswer
        self.lastSeq = lastSeq
        self.turns = turns
        self.modelLabel = modelLabel
        self.source = source
        self.latencyMs = latencyMs
        self.usage = usage
        self.redactedCount = redactedCount
        self.errorCode = errorCode
        self.userMessage = userMessage
        self.fallbackPrompt = fallbackPrompt
    }
}

// ============================================================================
// NDJSON IPC Wire Messages
// ============================================================================

public enum IpcServerMessage: Sendable, Equatable {
    case snapshot(
        sessions: [LiveSessionSnapshot],
        workspaces: [WorkspaceSummary]?,
        llmUsage: LlmUsageSummary?,
        pendingInteractions: [InteractionRequest]?,
        notch: NotchPillState?,
        agentSources: [AgentSourceStatus]?,
        harnessWorkshop: HarnessWorkshopSnapshot?,
        managedArtifacts: ManagedArtifactsSnapshot?,
        approvalAudit: ApprovalAuditSnapshot?,
        distilledObservability: DistilledObservabilitySnapshot? = nil,
        projectRetrospective: ProjectRetrospectiveSnapshot? = nil,
        contextPolicy: ContextPolicySnapshot? = nil,
        otlpReceiver: OtlpReceiverStatus? = nil,
        commandSloConfig: CommandSloConfigSnapshot? = nil,
        ts: Double
    )
    case sessionUpdate(
        session: LiveSessionSnapshot,
        workspaces: [WorkspaceSummary]?,
        llmUsage: LlmUsageSummary?,
        notch: NotchPillState?,
        ts: Double
    )
    case sessionRemoved(
        sessionId: String,
        workspaces: [WorkspaceSummary]?,
        notch: NotchPillState?,
        ts: Double
    )
    case ack(requestType: String, ok: Bool, detail: String?, ts: Double)
    case error(message: String, ts: Double)
    case pong(ts: Double)
    /// v0.9：daemon 推来一条新的交互请求（权限确认 / 问答）。
    case interactionPrompt(request: InteractionRequest, ts: Double)
    /// v0.9：某条请求已被裁决（用户点了允许 / 拒绝 / 回答，或超时回落原生弹窗）。
    case interactionResolved(requestId: String, action: InteractionAction, ts: Double)
    /// SmartFlow 经验沉淀候选列表更新（连接初始化、后台同步或用户确认/忽略后触发）。
    case assetCandidatesUpdate(
        assetCandidates: [AssetCandidate],
        lastDecision: AssetDecisionResult?,
        rejectedCandidates: [RejectedAtomRecord]? = nil,
        distillPolicy: DistillPolicyConfig? = nil,
        migrationNotice: UpgradeMigrationNotice? = nil,
        legacyAuditFindings: [LegacyAssetAuditFinding]? = nil,
        idleBudgetStatus: DistillIdleBudgetStatus? = nil,
        liveDistillPrompts: [LiveDistillPrompt]? = nil,
        unreadCandidateCount: Int? = nil,
        unreadCandidateIds: [String]? = nil,
        distilledObservability: DistilledObservabilitySnapshot? = nil,
        totalRejectedCount: Int? = nil,
        ts: Double
    )
    /// 按需 AI 复核 / 追问精修返回结果。
    case assetAiReviewResult(
        candidateId: String,
        ok: Bool,
        review: AssetAiReview?,
        error: String?,
        ts: Double
    )
    /// 四源接入开关与 Hook 挂载状态更新（连接初始化或控制指令回执后触发）。
    case agentSourcesUpdate(
        agentSources: [AgentSourceStatus],
        lastResult: SourceControlResult?,
        ts: Double
    )
    /// 能效工坊分析与策略状态更新（分析完成、状态变更或策略开关生效后触发）。
    case harnessWorkshopUpdate(
        workshop: HarnessWorkshopSnapshot,
        ts: Double
    )
    /// 托管资产盘点与撤回/迁回状态更新。
    case managedArtifactsUpdate(
        snapshot: ManagedArtifactsSnapshot,
        lastActionMessage: String?,
        lastActionOk: Bool?,
        ts: Double
    )
    /// Token 耗能解剖快照（按需扫描或缓存命中后下发）。
    case costAuditSnapshot(CostAuditSnapshot)
    /// 统一外部模型配置快照。
    case llmConfigSnapshot(snapshot: LlmConfigSnapshot, ts: Double)
    /// 保存外部模型配置回执。
    case llmConfigSaveResult(requestId: String, result: LlmConfigSaveResult, ts: Double)
    /// 模型连通性探测结果。
    case llmConfigTestResult(requestId: String, result: LlmConnectivityTestResult, ts: Double)
    /// 审批决策审计记录与会话同类放行规则更新。
    case approvalAuditUpdate(audit: ApprovalAuditSnapshot, lastRuleNotice: String?, ts: Double)
    /// Phase 3 (P5): 波次快照回退 / 撤销回退结果回执。
    case waveCheckpointResult(WaveCheckpointActionResult)
    /// Phase 5 (P7/S4): 无窗纠偏排队、撤回或平台评论回执。
    case headlessControlResult(HeadlessControlActionResult)
    /// Phase 7A: 远程/本地通知配置快照与在线状态回执。
    case notifyConfigSnapshot(
        requestId: String?,
        config: RemoteNotifyConfig,
        presenceState: String?,
        error: String?
    )
    /// Phase 7A: 远程出站通道测试回执。
    case notifyTestResult(
        requestId: String,
        ok: Bool,
        summary: String,
        results: [OutboundChannelDispatchResult]
    )
    /// Phase 7A: 守护进程触发的 macOS 本地系统通知。
    case localNotification(LocalNotificationPayload)
    /// Phase 7B: 该交互请求已推送至远程值守/审批渠道。
    case interactionRemoteNotified(InteractionRemoteNotifiedPayload)
    /// Phase 6B: Worktree 创建 / 检查 / 合回 / 清理结果回执。
    case worktreeActionResult(requestId: String, result: WorktreeActionResult)
    /// 单项目深度复盘状态与报告快照更新。
    case retrospectiveSnapshot(
        snapshot: ProjectRetrospectiveSnapshot,
        lastActionMessage: String?,
        lastActionOk: Bool?,
        lastAdoptedAssetId: String?,
        ts: Double
    )
    /// Vigil 自身 AI 调用全链路透明审计快照。
    case llmUsageAuditUpdate(audit: LlmUsageAuditSnapshot, ts: Double)
    /// 免疫追溯单条记录详情查询结果。
    case immuneTraceDetail(
        requestId: String?,
        ok: Bool,
        traceId: String,
        trace: ImmuneTraceDetailDTO?,
        error: String?
    )
    /// 免疫追溯用户反馈提交回执。
    case immuneTraceFeedbackResult(
        requestId: String?,
        ok: Bool,
        traceId: String,
        feedback: String,
        message: String
    )
    /// 清单完备性闸门人工豁免回执。
    case checklistWaiveResult(
        requestId: String?,
        ok: Bool,
        sessionId: String,
        waivedCount: Int,
        message: String
    )
    /// 全盘上下文消融体检结果快照。
    case contextAblationSnapshot(
        requestId: String?,
        ok: Bool,
        snapshot: ContextAblationSnapshot?,
        error: String?,
        ts: Double
    )
    /// 上下文消融可逆归档 / 还原回执。
    case contextAblationActionResult(
        requestId: String?,
        ok: Bool,
        result: ContextAblationActionResult,
        ts: Double
    )
    /// 会话维度换窗与压缩审计快照结果。
    case hygieneSessionAuditResult(
        requestId: String?,
        ok: Bool,
        snapshot: SessionHygieneAuditSnapshot,
        ts: Double
    )
    /// 飞行记录仪多锚点时间线快照结果。
    case flightTimelineResult(
        requestId: String,
        snapshot: FlightTimelineSnapshot,
        ts: Double? = nil
    )
    /// 飞行记录仪锚点 Diff 详情结果。
    case flightAnchorDiffResult(
        requestId: String,
        diff: FlightAnchorDiffResult,
        ts: Double? = nil
    )
    /// 飞行记录仪回退至指定锚点的结果。
    case flightRollbackResult(
        requestId: String,
        result: WaveCheckpointRollbackResultDTO,
        timeline: FlightTimelineSnapshot? = nil,
        ts: Double? = nil
    )
    /// 免疫系统审计汇总快照结果（支持晋升资格判断与活跃模式同步）。
    case immuneAuditSummaryResult(
        requestId: String? = nil,
        ok: Bool,
        summary: ImmuneAuditSummarySnapshotDTO,
        ts: Double? = nil
    )
    /// 会话健康提示静默 / 误报冷却下沉回执。
    case hygieneSnoozeResult(
        requestId: String? = nil,
        ok: Bool,
        sessionId: String,
        mode: String,
        error: String? = nil
    )
    /// 上下文容量与自动整理策略快照。
    case contextPolicySnapshot(ContextPolicySnapshot)
    /// 无头自动整理审计记录快照（独立下发，保持 snapshot 关联值结构向后兼容）。
    case autoCompactAuditSnapshot(snapshot: AutoCompactAuditSnapshot, ts: Double)
    /// 缓存保活审计记录快照。
    case cacheKeepaliveAuditSnapshot(snapshot: CacheKeepaliveAuditSnapshot, ts: Double)
    /// 本地 Loopback OTLP/HTTP 通用接收器状态回执（M9.1）。
    case otlpReceiverStatus(status: OtlpReceiverStatus, ts: Double)
    /// 全本机 Coding Agent Hook 盘点与冲突治理快照。
    case localHooksUpdate(snapshot: LocalHooksSnapshot, ts: Double)
    /// 单条本机外部 Hook 屏蔽 / 恢复 / 卸载操作回执。
    case localHooksMutateResult(result: LocalHookMutationResult, ts: Double)
    /// 灵动岛旁路 `/btw` 流式回答增量片段。
    case btwAskChunk(requestId: String, waveId: String, seq: Int, delta: String)
    /// 灵动岛旁路 `/btw` 终止回执（成功 / 降级 / 取消 / 失败）。
    case btwAskResult(BtwAskResultDTO)
    /// 命令卡死检测灵敏度与免打扰规则配置快照回执。
    case commandSloConfigSnapshot(
        requestId: String?,
        ok: Bool,
        config: CommandSloConfigSnapshot,
        error: String?,
        ts: Double
    )
}

extension IpcServerMessage: Decodable {
    private enum CodingKeys: String, CodingKey {
        case type, sessions, session, sessionId, requestType, ok, detail, message, ts, llmUsage
        case workspaces, pendingInteractions, notch, request, requestId, action, response
        case assetCandidates, lastDecision, agentSources, lastResult
        case rejectedCandidates, totalRejectedCount, distillPolicy, migrationNotice
        case legacyAuditFindings, idleBudgetStatus, liveDistillPrompts, unreadCandidateCount, unreadCandidateIds
        case distilledObservability, projectRetrospective, contextPolicy, otlpReceiver, commandSloConfig, status
        case candidateId, review, error
        case harnessWorkshop, workshop
        case managedArtifacts, snapshot, lastActionMessage, lastActionOk, lastAdoptedAssetId
        case llmConfig, result
        case approvalAudit, audit, lastRuleNotice
        case config, presenceState, summary, results, payload, notification
        case traceId, trace, feedback, mode
        case diff, timeline
        case waivedCount
        case waveId, seq, delta
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        let ts = try container.decodeIfPresent(Double.self, forKey: .ts) ?? 0
        switch type {
        // workspaces 为 v0.5 新增：旧版 daemon 完全不发该字段，decodeIfPresent 保持向后兼容。
        case "snapshot":
            let sessions = container.lossyArray(LiveSessionSnapshot.self, forKey: .sessions)
            let workspaces = container.lossyOptionalArray(WorkspaceSummary.self, forKey: .workspaces)
            let llmUsage = container.tolerant(LlmUsageSummary.self, forKey: .llmUsage)
            // v0.9：旧版 daemon 完全不发该字段 → nil（保持已有待处理队列不动）。
            let pending = container.lossyOptionalArray(InteractionRequest.self, forKey: .pendingInteractions)
            let notch = container.tolerant(NotchPillState.self, forKey: .notch)
            let agentSources = container.lossyOptionalArray(AgentSourceStatus.self, forKey: .agentSources)
            let harnessWorkshop = container.tolerant(HarnessWorkshopSnapshot.self, forKey: .harnessWorkshop)
            let managedArtifacts = container.tolerant(ManagedArtifactsSnapshot.self, forKey: .managedArtifacts)
            let approvalAudit = container.tolerant(ApprovalAuditSnapshot.self, forKey: .approvalAudit)
            let distilledObservability = (try? container.decodeIfPresent(DistilledObservabilitySnapshot.self, forKey: .distilledObservability)) ?? nil
            let projectRetrospective = container.tolerant(ProjectRetrospectiveSnapshot.self, forKey: .projectRetrospective)
            let contextPolicy = container.tolerant(ContextPolicySnapshot.self, forKey: .contextPolicy)
            let otlpReceiver = container.tolerant(OtlpReceiverStatus.self, forKey: .otlpReceiver)
            let commandSloConfig = container.tolerant(CommandSloConfigSnapshot.self, forKey: .commandSloConfig)
            // Note: TS `snapshot` may also carry optional `assetCandidates` and `llmConfig`
            // (already pushed via dedicated `asset_candidates_update` / `llm_config_snapshot` messages).
            self = .snapshot(
                sessions: sessions,
                workspaces: workspaces,
                llmUsage: llmUsage,
                pendingInteractions: pending,
                notch: notch,
                agentSources: agentSources,
                harnessWorkshop: harnessWorkshop,
                managedArtifacts: managedArtifacts,
                approvalAudit: approvalAudit,
                distilledObservability: distilledObservability,
                projectRetrospective: projectRetrospective,
                contextPolicy: contextPolicy,
                otlpReceiver: otlpReceiver,
                commandSloConfig: commandSloConfig,
                ts: ts
            )
        case "session_update":
            let session = try container.decode(LiveSessionSnapshot.self, forKey: .session)
            let workspaces = container.lossyOptionalArray(WorkspaceSummary.self, forKey: .workspaces)
            let llmUsage = container.tolerant(LlmUsageSummary.self, forKey: .llmUsage)
            let notch = container.tolerant(NotchPillState.self, forKey: .notch)
            self = .sessionUpdate(session: session, workspaces: workspaces, llmUsage: llmUsage, notch: notch, ts: ts)
        case "session_removed":
            let sessionId = try container.decode(String.self, forKey: .sessionId)
            let workspaces = container.tolerant([WorkspaceSummary].self, forKey: .workspaces)
            let notch = container.tolerant(NotchPillState.self, forKey: .notch)
            self = .sessionRemoved(sessionId: sessionId, workspaces: workspaces, notch: notch, ts: ts)
        case "ack":
            let requestType = try container.decode(String.self, forKey: .requestType)
            let ok = try container.decode(Bool.self, forKey: .ok)
            let detail = (try container.decodeIfPresent(String.self, forKey: .detail))
                ?? container.tolerant(String.self, forKey: .message)
            self = .ack(requestType: requestType, ok: ok, detail: detail, ts: ts)
        case "error":
            let message = try container.decode(String.self, forKey: .message)
            self = .error(message: message, ts: ts)
        case "pong":
            self = .pong(ts: ts)
        case "interaction_prompt":
            let request = try container.decode(InteractionRequest.self, forKey: .request)
            self = .interactionPrompt(request: request, ts: ts)
        case "interaction_resolved":
            let requestId = try container.decode(String.self, forKey: .requestId)
            let action = container.tolerant(InteractionAction.self, forKey: .action) ?? .fallbackNative
            self = .interactionResolved(requestId: requestId, action: action, ts: ts)
        case "interaction_result":
            // v0.9 兼容帧：daemon 也可能直接回执最终结果（response 里带 action）。
            // 语义等价于「已裁决」——映射成 interactionResolved，永远不抛错。
            let response = container.tolerant(InteractionResponse.self, forKey: .response)
            self = .interactionResolved(
                requestId: response?.requestId ?? "",
                action: response?.action ?? .fallbackNative,
                ts: ts
            )
        case "asset_candidates_update":
            let candidates = container.lossyArray(AssetCandidate.self, forKey: .assetCandidates)
            let lastDecision = container.tolerant(AssetDecisionResult.self, forKey: .lastDecision)
            let rejectedCandidates = container.lossyOptionalArray(RejectedAtomRecord.self, forKey: .rejectedCandidates)
            let totalRejectedCount = container.tolerant(Int.self, forKey: .totalRejectedCount)
            let distillPolicy = container.tolerant(DistillPolicyConfig.self, forKey: .distillPolicy)
            let migrationNotice = container.tolerant(UpgradeMigrationNotice.self, forKey: .migrationNotice)
            let legacyAuditFindings = container.lossyOptionalArray(LegacyAssetAuditFinding.self, forKey: .legacyAuditFindings)
            let idleBudgetStatus = container.tolerant(DistillIdleBudgetStatus.self, forKey: .idleBudgetStatus)
            let liveDistillPrompts = container.lossyOptionalArray(LiveDistillPrompt.self, forKey: .liveDistillPrompts)
            let unreadCandidateCount = container.tolerant(Int.self, forKey: .unreadCandidateCount)
            let unreadCandidateIds = container.lossyOptionalArray(String.self, forKey: .unreadCandidateIds)
            let distilledObservability = (try? container.decodeIfPresent(DistilledObservabilitySnapshot.self, forKey: .distilledObservability)) ?? nil
            self = .assetCandidatesUpdate(
                assetCandidates: candidates,
                lastDecision: lastDecision,
                rejectedCandidates: rejectedCandidates,
                distillPolicy: distillPolicy,
                migrationNotice: migrationNotice,
                legacyAuditFindings: legacyAuditFindings,
                idleBudgetStatus: idleBudgetStatus,
                liveDistillPrompts: liveDistillPrompts,
                unreadCandidateCount: unreadCandidateCount,
                unreadCandidateIds: unreadCandidateIds,
                distilledObservability: distilledObservability,
                totalRejectedCount: totalRejectedCount,
                ts: ts
            )
        case "asset_ai_review_result":
            let candidateId = container.tolerant(String.self, forKey: .candidateId) ?? ""
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let review = container.tolerant(AssetAiReview.self, forKey: .review)
            let error = container.tolerant(String.self, forKey: .error)
            self = .assetAiReviewResult(
                candidateId: candidateId,
                ok: ok,
                review: review,
                error: error,
                ts: ts
            )
        case "agent_sources_update":
            let sources = container.tolerant([AgentSourceStatus].self, forKey: .agentSources) ?? []
            let lastResult = container.tolerant(SourceControlResult.self, forKey: .lastResult)
            self = .agentSourcesUpdate(
                agentSources: sources,
                lastResult: lastResult,
                ts: ts
            )
        case "harness_workshop_update":
            let workshop = container.tolerant(HarnessWorkshopSnapshot.self, forKey: .workshop)
                ?? HarnessWorkshopSnapshot()
            self = .harnessWorkshopUpdate(
                workshop: workshop,
                ts: ts
            )
        case "managed_artifacts_update":
            let snapshot = container.tolerant(ManagedArtifactsSnapshot.self, forKey: .snapshot)
                ?? ManagedArtifactsSnapshot()
            let lastActionMessage = container.tolerant(String.self, forKey: .lastActionMessage)
            let lastActionOk = container.tolerant(Bool.self, forKey: .lastActionOk)
            self = .managedArtifactsUpdate(
                snapshot: snapshot,
                lastActionMessage: lastActionMessage,
                lastActionOk: lastActionOk,
                ts: ts
            )
        case "cost_audit_snapshot":
            let snapshot = container.tolerant(CostAuditSnapshot.self, forKey: .snapshot)
                ?? CostAuditSnapshot()
            self = .costAuditSnapshot(snapshot)
        case "llm_config_snapshot":
            let snapshot = container.tolerant(LlmConfigSnapshot.self, forKey: .snapshot)
                ?? LlmConfigSnapshot()
            self = .llmConfigSnapshot(snapshot: snapshot, ts: ts)
        case "llm_config_save_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let result = container.tolerant(LlmConfigSaveResult.self, forKey: .result)
                ?? LlmConfigSaveResult(ok: false, message: "")
            self = .llmConfigSaveResult(requestId: requestId, result: result, ts: ts)
        case "llm_config_test_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let result = container.tolerant(LlmConnectivityTestResult.self, forKey: .result)
                ?? LlmConnectivityTestResult(ok: false, latencyMs: 0)
            self = .llmConfigTestResult(requestId: requestId, result: result, ts: ts)
        case "approval_audit_update":
            let audit = container.tolerant(ApprovalAuditSnapshot.self, forKey: .audit) ?? .empty
            let lastRuleNotice = container.tolerant(String.self, forKey: .lastRuleNotice)
            self = .approvalAuditUpdate(audit: audit, lastRuleNotice: lastRuleNotice, ts: ts)
        case "wave_checkpoint_result":
            let result: WaveCheckpointActionResult
            if let nested = container.tolerant(WaveCheckpointActionResult.self, forKey: .result) {
                result = nested
            } else {
                result = try WaveCheckpointActionResult(from: decoder)
            }
            self = .waveCheckpointResult(result)
        case "headless_control_result":
            let result: HeadlessControlActionResult
            if let nested = container.tolerant(HeadlessControlActionResult.self, forKey: .result) {
                result = nested
            } else {
                result = try HeadlessControlActionResult(from: decoder)
            }
            self = .headlessControlResult(result)
        case "notify_config_snapshot":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let config = container.tolerant(RemoteNotifyConfig.self, forKey: .config) ?? .default
            let presenceState = container.tolerant(String.self, forKey: .presenceState)
            let error = container.tolerant(String.self, forKey: .error)
            self = .notifyConfigSnapshot(
                requestId: requestId,
                config: config,
                presenceState: presenceState,
                error: error
            )
        case "notify_test_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let summary = container.tolerant(String.self, forKey: .summary) ?? ""
            let results = container.lossyArray(OutboundChannelDispatchResult.self, forKey: .results)
            self = .notifyTestResult(
                requestId: requestId,
                ok: ok,
                summary: summary,
                results: results
            )
        case "local_notification":
            let payload: LocalNotificationPayload
            if let nestedPayload = container.tolerant(LocalNotificationPayload.self, forKey: .payload) {
                payload = nestedPayload
            } else if let nestedNotification = container.tolerant(LocalNotificationPayload.self, forKey: .notification) {
                payload = nestedNotification
            } else {
                payload = try LocalNotificationPayload(from: decoder)
            }
            self = .localNotification(payload)
        case "interaction_remote_notified":
            let payload: InteractionRemoteNotifiedPayload
            if let nestedPayload = container.tolerant(InteractionRemoteNotifiedPayload.self, forKey: .payload) {
                payload = nestedPayload
            } else {
                payload = try InteractionRemoteNotifiedPayload(from: decoder)
            }
            self = .interactionRemoteNotified(payload)
        case "worktree_action_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let result: WorktreeActionResult
            if let nested = container.tolerant(WorktreeActionResult.self, forKey: .result) {
                result = nested
            } else {
                result = try WorktreeActionResult(from: decoder)
            }
            self = .worktreeActionResult(requestId: requestId, result: result)
        case "retrospective_snapshot":
            let snapshot = container.tolerant(ProjectRetrospectiveSnapshot.self, forKey: .snapshot)
                ?? ProjectRetrospectiveSnapshot()
            let lastActionMessage = container.tolerant(String.self, forKey: .lastActionMessage)
            let lastActionOk = container.tolerant(Bool.self, forKey: .lastActionOk)
            let lastAdoptedAssetId = container.tolerant(String.self, forKey: .lastAdoptedAssetId)
            self = .retrospectiveSnapshot(
                snapshot: snapshot,
                lastActionMessage: lastActionMessage,
                lastActionOk: lastActionOk,
                lastAdoptedAssetId: lastAdoptedAssetId,
                ts: ts
            )
        case "llm_usage_audit_update":
            let audit = container.tolerant(LlmUsageAuditSnapshot.self, forKey: .audit) ?? .empty
            self = .llmUsageAuditUpdate(audit: audit, ts: ts)
        case "immune_trace_detail":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let traceId = container.tolerant(String.self, forKey: .traceId) ?? ""
            let trace = container.tolerant(ImmuneTraceDetailDTO.self, forKey: .trace)
            let error = container.tolerant(String.self, forKey: .error)
            self = .immuneTraceDetail(
                requestId: requestId,
                ok: ok,
                traceId: traceId,
                trace: trace,
                error: error
            )
        case "immune_trace_feedback_result":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let traceId = container.tolerant(String.self, forKey: .traceId) ?? ""
            let feedback = container.tolerant(String.self, forKey: .feedback) ?? "none"
            let message = container.tolerant(String.self, forKey: .message) ?? ""
            self = .immuneTraceFeedbackResult(
                requestId: requestId,
                ok: ok,
                traceId: traceId,
                feedback: feedback,
                message: message
            )
        case "checklist_waive_result":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
            let waivedCount = container.tolerant(Int.self, forKey: .waivedCount) ?? 0
            let message = container.tolerant(String.self, forKey: .message) ?? ""
            self = .checklistWaiveResult(
                requestId: requestId,
                ok: ok,
                sessionId: sessionId,
                waivedCount: waivedCount,
                message: message
            )
        case "context_ablation_snapshot":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let snapshot = container.tolerant(ContextAblationSnapshot.self, forKey: .snapshot)
            let error = container.tolerant(String.self, forKey: .error)
            self = .contextAblationSnapshot(
                requestId: requestId,
                ok: ok,
                snapshot: snapshot,
                error: error,
                ts: ts
            )
        case "context_ablation_action_result":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let result = container.tolerant(ContextAblationActionResult.self, forKey: .result)
                ?? ContextAblationActionResult(ok: ok, action: "archive", assetId: "")
            self = .contextAblationActionResult(
                requestId: requestId,
                ok: ok,
                result: result,
                ts: ts
            )
        case "hygiene_session_audit_result":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let snapshot = container.tolerant(SessionHygieneAuditSnapshot.self, forKey: .snapshot)
                ?? SessionHygieneAuditSnapshot()
            self = .hygieneSessionAuditResult(
                requestId: requestId,
                ok: ok,
                snapshot: snapshot,
                ts: ts
            )
        case "flight_timeline_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let snapshot = container.tolerant(FlightTimelineSnapshot.self, forKey: .snapshot)
                ?? FlightTimelineSnapshot()
            let optionalTs = try? container.decodeIfPresent(Double.self, forKey: .ts)
            self = .flightTimelineResult(
                requestId: requestId,
                snapshot: snapshot,
                ts: optionalTs
            )
        case "flight_anchor_diff_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let diff = container.tolerant(FlightAnchorDiffResult.self, forKey: .diff)
                ?? FlightAnchorDiffResult()
            let optionalTs = try? container.decodeIfPresent(Double.self, forKey: .ts)
            self = .flightAnchorDiffResult(
                requestId: requestId,
                diff: diff,
                ts: optionalTs
            )
        case "flight_rollback_result":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let result = container.tolerant(WaveCheckpointRollbackResultDTO.self, forKey: .result)
                ?? WaveCheckpointRollbackResultDTO(ok: false, checkpointId: "")
            let timeline = container.tolerant(FlightTimelineSnapshot.self, forKey: .timeline)
            let optionalTs = try? container.decodeIfPresent(Double.self, forKey: .ts)
            self = .flightRollbackResult(
                requestId: requestId,
                result: result,
                timeline: timeline,
                ts: optionalTs
            )
        case "immune_audit_summary_result":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let summary = container.tolerant(ImmuneAuditSummarySnapshotDTO.self, forKey: .summary)
                ?? ImmuneAuditSummarySnapshotDTO()
            let optionalTs = try? container.decodeIfPresent(Double.self, forKey: .ts)
            self = .immuneAuditSummaryResult(
                requestId: requestId,
                ok: ok,
                summary: summary,
                ts: optionalTs
            )
        case "hygiene_snooze_result":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let sessionId = container.tolerant(String.self, forKey: .sessionId) ?? ""
            let mode = container.tolerant(String.self, forKey: .mode) ?? "session"
            let error = container.tolerant(String.self, forKey: .error)
            self = .hygieneSnoozeResult(
                requestId: requestId,
                ok: ok,
                sessionId: sessionId,
                mode: mode,
                error: error
            )
        case "context_policy_snapshot":
            let snapshot = container.tolerant(ContextPolicySnapshot.self, forKey: .snapshot)
                ?? ContextPolicySnapshot()
            self = .contextPolicySnapshot(snapshot)
        case "auto_compact_audit_snapshot":
            let snapshot = container.tolerant(AutoCompactAuditSnapshot.self, forKey: .snapshot)
                ?? .empty()
            self = .autoCompactAuditSnapshot(snapshot: snapshot, ts: ts)
        case "cache_keepalive_audit_snapshot":
            let snapshot = container.tolerant(CacheKeepaliveAuditSnapshot.self, forKey: .snapshot)
                ?? .empty()
            self = .cacheKeepaliveAuditSnapshot(snapshot: snapshot, ts: ts)
        case "otlp_receiver_status":
            let status = container.tolerant(OtlpReceiverStatus.self, forKey: .status)
                ?? OtlpReceiverStatus.placeholderDisabled
            self = .otlpReceiverStatus(status: status, ts: ts)
        case "local_hooks_update":
            let snapshot = container.tolerant(LocalHooksSnapshot.self, forKey: .snapshot)
                ?? LocalHooksSnapshot()
            self = .localHooksUpdate(snapshot: snapshot, ts: ts)
        case "local_hooks_mutate_result":
            let result = container.tolerant(LocalHookMutationResult.self, forKey: .result)
                ?? LocalHookMutationResult(
                    ok: false,
                    action: .mute,
                    hookId: "",
                    message: "操作响应解析失败",
                    snapshot: LocalHooksSnapshot()
                )
            self = .localHooksMutateResult(result: result, ts: ts)
        case "btw_ask_chunk":
            let requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
            let waveId = container.tolerant(String.self, forKey: .waveId) ?? ""
            let seq = container.tolerant(Int.self, forKey: .seq) ?? 0
            let delta = container.tolerant(String.self, forKey: .delta) ?? ""
            self = .btwAskChunk(
                requestId: requestId,
                waveId: waveId,
                seq: seq,
                delta: delta
            )
        case "btw_ask_result":
            let result = (try? BtwAskResultDTO(from: decoder))
                ?? BtwAskResultDTO(
                    requestId: container.tolerant(String.self, forKey: .requestId) ?? "",
                    waveId: container.tolerant(String.self, forKey: .waveId) ?? "",
                    ok: container.tolerant(Bool.self, forKey: .ok) ?? false,
                    errorCode: "network_error",
                    userMessage: "旁路问答响应解析失败"
                )
            self = .btwAskResult(result)
        case "command_slo_config_snapshot":
            let requestId = container.tolerant(String.self, forKey: .requestId)
            let ok = container.tolerant(Bool.self, forKey: .ok) ?? false
            let config = container.tolerant(CommandSloConfigSnapshot.self, forKey: .config)
                ?? CommandSloConfigSnapshot()
            let error = container.tolerant(String.self, forKey: .error)
            self = .commandSloConfigSnapshot(
                requestId: requestId,
                ok: ok,
                config: config,
                error: error,
                ts: ts
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown IpcServerMessage type: \(type)"
            )
        }
    }
}

public enum IpcClientMessage: Sendable, Encodable {
    case subscribe
    case getSnapshot
    case ping(ts: Double)
    /// 缺省时只瞄准 episodeId；带上 turnId 则让诊断器直接产出轮次级叙事。
    case requestDiagnose(sessionId: String, episodeId: String?, turnId: String?)
    /// v0.9：把用户在灵动岛上的裁决回给 daemon（allow / deny / answer / fallback_native）。
    case interactionResponse(InteractionResponse)
    /// 用户在经验沉淀面板中点击「确认沉淀」或「忽略」。
    case assetDecision(AssetDecisionRequest)
    /// 按需触发单条经验的 AI 复核。
    case assetAiReview(candidateId: String, force: Bool?)
    /// 按用户指令增量精修单条经验。
    case assetAiRefine(
        candidateId: String,
        instruction: String,
        currentTitle: String?,
        currentDraft: String?,
        currentExportKind: AssetExportKind?
    )
    /// 设置页四源监听开关或 Hook 安装/卸载控制指令。
    case sourceControl(SourceControlAction)
    /// 客户端上报当前前台应用与 Antigravity 已挂载面板焦点状态。
    case clientFocusState(ClientFocusState)
    /// 手动刷新能效工坊全量历史分析。
    case harnessWorkshopRefresh(days: Int?)
    /// 刷新本机 Vigil 托管与外部注入资产盘点。
    case managedArtifactsRefresh
    /// 单条、按类别或全量卸载托管资产。
    case managedArtifactsUninstall(
        artifactId: String?,
        category: ManagedArtifactCategory?,
        mode: ArtifactUninstallMode?
    )
    /// 将历史散落规则一键迁回 `~/.vigil/handbook/`。
    case managedArtifactsMigrate
    /// 请求刷新 Token 耗能解剖快照（sync=false 优先命中缓存，sync=true 强制重新扫描）。
    case costAuditRefresh(days: Int?, sync: Bool?)
    /// 刷新本机 LLM 渠道发现与配置文件。
    case llmConfigRefresh
    /// 保存 LLM 配置（支持 NSNull 显式清空字段）。
    case llmConfigSave(requestId: String, config: [String: IpcJsonValue])
    /// 实时测试模型或渠道连通性。
    case llmConfigTest(requestId: String, target: [String: IpcJsonValue])
    /// 运行时护栏提醒与高危终端命令二次确认开关配置。
    case runtimeGuardrailConfig(
        enabled: Bool? = nil,
        dangerousCommandGuardEnabled: Bool? = nil,
        gitPushAndReleaseGuardEnabled: Bool? = nil,
        headlessGitGuardEnabled: Bool? = nil,
        preventRepeatLargeReadEnabled: Bool? = nil,
        preventRunawayCommandEnabled: Bool? = nil,
        preventInteractiveHangEnabled: Bool? = nil,
        secretGuardEnabled: Bool? = nil,
        coldCacheAlertEnabled: Bool? = nil,
        cacheKeepaliveEnabled: Bool? = nil,
        cacheKeepaliveMaxPings: Int? = nil,
        cacheKeepalivePauseOnBattery: Bool? = nil,
        cacheKeepaliveMinContextTokens: Int? = nil,
        agyIslandQuestionReplyEnabled: Bool? = nil,
        immuneRuleModes: [String: String]? = nil,
        steeringAutonomyMode: String? = nil,
        trustedProjects: [String]? = nil,
        dangerousCommandExcludeProjects: [String]? = nil,
        gitPushAndReleaseExcludeProjects: [String]? = nil
    )
    /// Phase 5 (S4): 向无窗托管会话排队一条实时纠偏或急停指令（可选附带本地图片路径，最多 8 张）。
    case headlessSteerEnqueue(
        requestId: String,
        cwd: String,
        sessionId: String?,
        mode: HeadlessSteeringMode,
        message: String,
        attachments: [String]? = nil,
        terminateStalledProcess: Bool? = nil
    )
    /// Phase 5 (S4) / 6A: 撤回排队中的实时纠偏指令（可选按 sessionId 精准定位）。
    case headlessSteerClear(requestId: String, cwd: String, sessionId: String? = nil)
    /// 人工兜底：强制收口卡死/远端已停止的本地会话运行态并清空排队指令。
    case sessionForceSettle(requestId: String, cwd: String, sessionId: String? = nil, reason: String? = nil)
    /// Phase 5 (S4): 任务结束后直接向外部编排平台回写评论唤醒重跑（可选附带本地图片路径，最多 8 张）。
    case orchestratorPostComment(
        requestId: String,
        provider: String,
        issueId: String,
        cwd: String?,
        content: String,
        attachments: [String]? = nil
    )
    /// 刷新审批决策审计记录与活跃会话同类放行规则。
    case approvalAuditRefresh
    /// 撤销单条或清空全部会话同类放行规则。
    case revokeAlwaysAllowRule(sessionId: String?, ruleKey: String?, clearAll: Bool)
    /// Phase 3 (P5): 对指定波次执行快照回退。
    case rollbackWaveCheckpoint(
        requestId: String,
        cwd: String,
        waveId: String,
        checkpointId: String? = nil,
        filePaths: [String]? = nil,
        reason: String? = nil
    )
    /// Phase 3 (P5): 撤销刚执行的波次回退。
    case undoWaveRollback(
        requestId: String,
        cwd: String,
        waveId: String,
        checkpointId: String? = nil
    )
    /// Phase 4 (P4): 新增或更新持久化命令门禁规则。
    case policyRuleUpsert(
        scope: String,
        cwd: String?,
        ruleId: String?,
        pattern: String,
        action: String,
        reason: String,
        enabled: Bool?,
        excludeProjects: [String]? = nil
    )
    /// Phase 4 (P4): 删除持久化命令门禁规则。
    case policyRuleDelete(filePath: String, ruleId: String)
    /// 新增或更新持久化代码红线规则（codeRules）。
    case policyCodeRuleUpsert(
        scope: String,
        cwd: String?,
        ruleId: String?,
        files: [String],
        exclude: [String]?,
        forbidPattern: String?,
        forbidImportsFrom: [String]? = nil,
        commentPolicy: CommentPolicyConfig? = nil,
        protectPath: Bool,
        ignoreCommentLines: Bool,
        severity: String,
        reason: String,
        fixHint: String?,
        enabled: Bool?,
        excludeProjects: [String]? = nil
    )
    /// 删除持久化代码红线规则（codeRules）。
    case policyCodeRuleDelete(filePath: String, ruleId: String)
    /// 新增或更新持久化提交前必检契约（deliveryContracts）。
    case policyDeliveryContractUpsert(
        scope: String,
        cwd: String?,
        ruleId: String?,
        whenModified: [String],
        exclude: [String]?,
        requireVerify: [String],
        label: String,
        verifyHint: String,
        enabled: Bool?,
        excludeProjects: [String]? = nil
    )
    /// 删除持久化提交前必检契约（deliveryContracts）。
    case policyDeliveryContractDelete(filePath: String, ruleId: String)
    /// Phase 4: 上报实时纠偏信号至经验资产池。
    case recordLiveCorrection(
        kind: String,
        agent: String,
        cwd: String?,
        projectName: String?,
        title: String,
        detail: String?,
        command: String?,
        reason: String?,
        sessionId: String?
    )
    /// Phase 7A: 查询远程/本地通知配置。
    case notifyConfigGet(requestId: String)
    /// Phase 7A: 更新远程/本地通知配置。
    case notifyConfigUpdate(requestId: String, config: RemoteNotifyConfig)
    /// Phase 7A: 发送远程出站通知测试消息。
    case notifyTest(requestId: String, channelId: String? = nil)
    /// Phase 6B: 创建独立 Git Worktree 隔离冲突会话。
    case worktreeCreate(
        requestId: String,
        repoRoot: String,
        baseRef: String?,
        branchSlug: String,
        targetDir: String?
    )
    /// Phase 6B: 检查 Worktree 相对基线的差异摘要。
    case worktreeInspect(
        requestId: String,
        worktreePath: String,
        baseRef: String?
    )
    /// Phase 6B: 安全拍快照并将 Worktree 分支合回主仓。
    case worktreeMergeBack(
        requestId: String,
        mainRepoRoot: String,
        worktreePath: String,
        branch: String,
        strategy: String
    )
    /// Phase 6B: 清理并移除 Worktree（可选删除分支）。
    case worktreeRemove(
        requestId: String,
        mainRepoRoot: String,
        worktreePath: String,
        deleteBranch: Bool,
        force: Bool
    )
    /// 同步「只看我的」聚焦开关与已认领工作区标识集合。
    case focusFilterUpdate(focusMineOnly: Bool, claimedKeys: [String])
    /// Distillation v2: 局部更新沉淀策略配置。
    case distillPolicyUpdate(patch: DistillPolicyPatch)
    /// Distillation v2: 手动触发规则沉淀扫描。
    case distillScanNow(includeSemanticJudge: Bool)
    /// Distillation v2: 从未通过明细中捞回被拦截的候选原子。
    case distillRescueRejected(fingerprint: String)
    /// Distillation v2: 关闭升级迁移提示横幅。
    case dismissMigrationNotice
    /// Distillation v2: 响应灵动岛实时沉淀微条。
    case liveDistillAction(promptId: String, action: String, dismissReason: AssetDismissReason? = nil)
    /// Distillation v2: 标记待审经验候选已读，清零数字角标。
    case distillMarkSeen(candidateIds: [String]? = nil)
    /// Distillation v2: 对存量规则复检告警执行持久化保留或一键收窄。
    case legacyAuditAction(assetId: String, code: String, action: String, narrowPattern: String? = nil)
    /// Distillation v2: 停用并移除已生效的沉淀规则资产。
    case distillDisableAsset(assetId: String)
    /// Distillation v2: 对技能执行双向演化（绑定/解除提交前门禁，或退化转为项目规矩）。
    case distillEvolveSkill(assetId: String, action: DistillSkillEvolutionAction)
    /// Distillation v2: 将已启用的单项目规则一键升级为全局规则。
    case distillPromoteAssetGlobal(assetId: String)
    /// Distillation v2: 将已升级为全局的规则退回原项目单独生效。
    case distillDemoteAssetProject(assetId: String)
    /// 单项目深度复盘：拉取项目列表与已生成复盘快照。
    case retrospectiveList
    /// 单项目深度复盘：触发指定项目的深度复盘生成。
    case retrospectiveRun(projectKey: String, force: Bool? = nil)
    /// 单项目深度复盘：采纳或忽略复盘产出条目。
    case retrospectiveDecideItem(projectKey: String, itemId: String, action: RetrospectiveDecisionAction)
    /// 查询 Vigil 自身 AI 调用全链路审计快照。
    case llmUsageAuditGet(limit: Int? = nil)
    /// 查询单条免疫追溯详情与判定依据。
    case immuneTraceGet(requestId: String? = nil, traceId: String)
    /// 提交免疫追溯用户反馈（如误报 / 有帮助 / 暂缓）。
    case immuneTraceFeedback(requestId: String? = nil, traceId: String, feedback: String, note: String? = nil)
    /// 人工豁免当前会话/波次的未结案任务清单项（单项或整波一键豁免结案）。
    case checklistWaive(
        requestId: String? = nil,
        sessionId: String,
        waveId: String? = nil,
        itemIds: [String]? = nil,
        waiveAll: Bool = false,
        note: String? = nil
    )
    /// 触发全盘上下文消融体检扫描。
    case contextAblationScan(requestId: String? = nil, windowDays: Int? = nil)
    /// 将僵尸 Skill 或独立规则可逆归档停用。
    case contextAblationArchive(requestId: String? = nil, assetId: String)
    /// 将已归档资产一键还原到原目录。
    case contextAblationRestore(requestId: String? = nil, assetId: String)
    /// 查询按会话聚合的换窗与压缩审计账单。
    case hygieneSessionAudit(requestId: String? = nil, sinceDays: Int? = nil)
    /// 查询免疫系统汇总审计报告与规则晋升状态。
    case immuneAuditSummary(requestId: String? = nil, sinceDays: Int? = nil)
    /// 拉取指定工作区或波次的多锚点飞行记录仪时间线。
    case flightTimelineList(
        requestId: String,
        cwd: String,
        waveId: String? = nil,
        sessionId: String? = nil,
        limit: Int? = nil
    )
    /// 查询指定锚点相对工作区或另一锚点的文件变更 Diff。
    case flightAnchorDiff(
        requestId: String,
        cwd: String,
        checkpointId: String,
        compareToCheckpointId: String? = nil
    )
    /// 回退工作区至指定飞行记录仪锚点（支持全量或局部文件）。
    case flightRollbackAnchor(
        requestId: String,
        cwd: String,
        checkpointId: String,
        waveId: String? = nil,
        filePaths: [String]? = nil,
        reason: String? = nil,
        allowPeerOverlap: Bool? = nil
    )
    /// 将用户对上下文健康提醒的忽略 / 冷却 / 误报反馈同步至 daemon。
    case hygieneSnooze(
        requestId: String? = nil,
        sessionId: String,
        mode: String,
        turns: Int? = nil,
        durationMs: Int? = nil,
        contextFillRatio: Double? = nil,
        traceId: String? = nil
    )
    /// 查询上下文容量与自动整理策略快照。
    case contextPolicyGet
    /// 更新后台无头工单默认预设或指定工具的自动整理预设。
    case contextPolicyUpdate(
        target: String,
        sourceId: String? = nil,
        preset: ContextCompactPresetId,
        forceTakeover: Bool? = nil
    )
    /// 将指定工具的上下文整理配置还原至接管前原值备份。
    case contextPolicyResetAgent(sourceId: String)
    /// 保留指定工具的外部手动修改值并重新对齐状态。
    case contextPolicyAdoptExternal(sourceId: String)
    /// 查询无头自动整理审计记录快照。
    case autoCompactAuditGet(windowDays: Int? = nil, limit: Int? = nil)
    /// 清空无头自动整理审计记录。
    case autoCompactAuditClear
    /// 查询缓存保活审计记录快照。
    case cacheKeepaliveAuditGet(windowDays: Int? = nil, limit: Int? = nil)
    /// 清空缓存保活审计记录。
    case cacheKeepaliveAuditClear
    /// 一键安装或卸载 Antigravity 极简保活 Sidecar 组件。
    case cacheKeepaliveSidecarInstall(uninstall: Bool? = nil)
    /// 查询本地 Loopback OTLP/HTTP 接收器状态。
    case otlpReceiverGet
    /// 更新本地 Loopback OTLP/HTTP 接收器开关或端口。
    case otlpReceiverConfig(enabled: Bool? = nil, port: Int? = nil)
    /// 一键安装或卸载长尾 OTLP 工具接入。
    case otlpToolControl(toolId: String, action: String)
    /// 扫描本机所有 Coding Agent 的 Hook 配置与冲突。
    case localHooksRefresh
    /// 对指定本机外部 Hook 执行屏蔽 / 恢复 / 卸载操作。
    case localHooksMutate(hookId: String, action: LocalHookMutationAction)
    /// 灵动岛旁路 `/btw` 轻量问答请求（不打断任务、不落盘）。
    case btwAsk(
        requestId: String,
        waveId: String,
        sessionId: String,
        question: String,
        history: [BtwEphemeralTurnDTO]? = nil
    )
    /// 取消在途的旁路 `/btw` 请求。
    case btwAskCancel(requestId: String, waveId: String? = nil)
    /// 抑制 / 忽略某条命令卡死或耗时偏长提醒（24h 冷却或项目级白名单）。
    case commandSloSuppress(
        requestId: String? = nil,
        sessionId: String? = nil,
        commandKey: String,
        projectCwd: String? = nil,
        mode: CommandSloSuppressMode,
        durationMs: Double? = nil
    )
    /// 查询命令卡死检测配置与免打扰规则列表。
    case commandSloConfigGet(requestId: String? = nil)
    /// 更新命令卡死检测灵敏度。
    case commandSloSetSensitivity(requestId: String? = nil, sensitivity: CommandStallSensitivity)
    /// 移除单条或清空命令免打扰规则。
    case commandSloRemoveOverride(requestId: String? = nil, key: String? = nil, clearAll: Bool? = nil)
    /// 上报宿主机睡眠、锁屏、低电量模式与电池供电状态（供缓存保活守卫判定）。
    case hostPresenceUpdate(
        isSleeping: Bool,
        isScreenLocked: Bool,
        isLowPowerMode: Bool,
        isOnBattery: Bool
    )
    /// 会话级手动暂停或恢复缓存自动保活。
    case cacheKeepaliveSessionToggle(sessionId: String, paused: Bool)

    private enum CodingKeys: String, CodingKey {
        case type, ts, sessionId, episodeId, turnId, response, decision, control, state, days, sync
        case artifactId, category, mode
        case candidateId, force, instruction, currentTitle, currentDraft, currentExportKind
        case requestId, config, target
        case enabled, dangerousCommandGuardEnabled, gitPushAndReleaseGuardEnabled, headlessGitGuardEnabled
        case preventRepeatLargeReadEnabled, preventRunawayCommandEnabled, preventInteractiveHangEnabled, secretGuardEnabled, coldCacheAlertEnabled
        case cacheKeepaliveEnabled, cacheKeepaliveMaxPings, cacheKeepalivePauseOnBattery, cacheKeepaliveMinContextTokens
        case isSleeping, isScreenLocked, isLowPowerMode, isOnBattery, paused, uninstall
        case agyIslandQuestionReplyEnabled, immuneRuleModes, steeringAutonomyMode
        case trustedProjects, dangerousCommandExcludeProjects, gitPushAndReleaseExcludeProjects
        case ruleKey, clearAll
        case cwd, waveId, checkpointId, compareToCheckpointId, filePaths, allowPeerOverlap
        case scope, ruleId, pattern, action, reason, filePath
        case files, exclude, excludeProjects, forbidPattern, forbidImportsFrom, commentPolicy, protectPath, ignoreCommentLines, severity, fixHint
        case whenModified, requireVerify, label, verifyHint
        case kind, agent, projectName, title, detail, command
        case message, provider, issueId, content, attachments, terminateStalledProcess
        case channelId
        case repoRoot, baseRef, branchSlug, targetDir, worktreePath, mainRepoRoot, branch, strategy
        case deleteBranch
        case focusMineOnly, claimedKeys
        case patch, includeSemanticJudge, fingerprint, promptId, dismissReason
        case candidateIds, assetId, code, narrowPattern
        case projectKey, itemId
        case limit
        case traceId, feedback, note
        case itemIds, waiveAll
        case windowDays, sinceDays
        case turns, durationMs, contextFillRatio
        case sourceId, preset, forceTakeover
        case port, toolId, hookId
        case question, history
        case commandKey, projectCwd, sensitivity, key
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .subscribe:
            try container.encode("subscribe", forKey: .type)
        case .getSnapshot:
            try container.encode("get_snapshot", forKey: .type)
        case .ping(let ts):
            try container.encode("ping", forKey: .type)
            try container.encode(ts, forKey: .ts)
        case let .requestDiagnose(sessionId, episodeId, turnId):
            try container.encode("request_diagnose", forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encodeIfPresent(episodeId, forKey: .episodeId)
            try container.encodeIfPresent(turnId, forKey: .turnId)
        case let .interactionResponse(response):
            try container.encode("interaction_response", forKey: .type)
            try container.encode(response, forKey: .response)
        case let .assetDecision(decision):
            try container.encode("asset_decision", forKey: .type)
            try container.encode(decision, forKey: .decision)
        case let .assetAiReview(candidateId, force):
            try container.encode("asset_ai_review", forKey: .type)
            try container.encode(candidateId, forKey: .candidateId)
            try container.encodeIfPresent(force, forKey: .force)
        case let .assetAiRefine(candidateId, instruction, currentTitle, currentDraft, currentExportKind):
            try container.encode("asset_ai_refine", forKey: .type)
            try container.encode(candidateId, forKey: .candidateId)
            try container.encode(instruction, forKey: .instruction)
            try container.encodeIfPresent(currentTitle, forKey: .currentTitle)
            try container.encodeIfPresent(currentDraft, forKey: .currentDraft)
            try container.encodeIfPresent(currentExportKind, forKey: .currentExportKind)
        case let .sourceControl(control):
            try container.encode("source_control", forKey: .type)
            try container.encode(control, forKey: .control)
        case let .clientFocusState(state):
            try container.encode("client_focus_state", forKey: .type)
            try container.encode(state, forKey: .state)
        case let .harnessWorkshopRefresh(days):
            try container.encode("harness_workshop_refresh", forKey: .type)
            try container.encodeIfPresent(days, forKey: .days)
        case .managedArtifactsRefresh:
            try container.encode("managed_artifacts_refresh", forKey: .type)
        case let .managedArtifactsUninstall(artifactId, category, mode):
            try container.encode("managed_artifacts_uninstall", forKey: .type)
            try container.encodeIfPresent(artifactId, forKey: .artifactId)
            try container.encodeIfPresent(category, forKey: .category)
            try container.encodeIfPresent(mode, forKey: .mode)
        case .managedArtifactsMigrate:
            try container.encode("managed_artifacts_migrate", forKey: .type)
        case let .costAuditRefresh(days, sync):
            try container.encode("cost_audit_refresh", forKey: .type)
            try container.encodeIfPresent(days, forKey: .days)
            try container.encodeIfPresent(sync, forKey: .sync)
        case .llmConfigRefresh:
            try container.encode("llm_config_refresh", forKey: .type)
        case let .llmConfigSave(requestId, config):
            try container.encode("llm_config_save", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(config, forKey: .config)
        case let .llmConfigTest(requestId, target):
            try container.encode("llm_config_test", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(target, forKey: .target)
        case let .runtimeGuardrailConfig(
            enabled,
            dangerousCommandGuardEnabled,
            gitPushAndReleaseGuardEnabled,
            headlessGitGuardEnabled,
            preventRepeatLargeReadEnabled,
            preventRunawayCommandEnabled,
            preventInteractiveHangEnabled,
            secretGuardEnabled,
            coldCacheAlertEnabled,
            cacheKeepaliveEnabled,
            cacheKeepaliveMaxPings,
            cacheKeepalivePauseOnBattery,
            cacheKeepaliveMinContextTokens,
            agyIslandQuestionReplyEnabled,
            immuneRuleModes,
            steeringAutonomyMode,
            trustedProjects,
            dangerousCommandExcludeProjects,
            gitPushAndReleaseExcludeProjects
        ):
            try container.encode("runtime_guardrail_config", forKey: .type)
            try container.encodeIfPresent(enabled, forKey: .enabled)
            try container.encodeIfPresent(dangerousCommandGuardEnabled, forKey: .dangerousCommandGuardEnabled)
            try container.encodeIfPresent(gitPushAndReleaseGuardEnabled, forKey: .gitPushAndReleaseGuardEnabled)
            try container.encodeIfPresent(headlessGitGuardEnabled, forKey: .headlessGitGuardEnabled)
            try container.encodeIfPresent(preventRepeatLargeReadEnabled, forKey: .preventRepeatLargeReadEnabled)
            try container.encodeIfPresent(preventRunawayCommandEnabled, forKey: .preventRunawayCommandEnabled)
            try container.encodeIfPresent(preventInteractiveHangEnabled, forKey: .preventInteractiveHangEnabled)
            try container.encodeIfPresent(secretGuardEnabled, forKey: .secretGuardEnabled)
            try container.encodeIfPresent(coldCacheAlertEnabled, forKey: .coldCacheAlertEnabled)
            try container.encodeIfPresent(cacheKeepaliveEnabled, forKey: .cacheKeepaliveEnabled)
            try container.encodeIfPresent(cacheKeepaliveMaxPings, forKey: .cacheKeepaliveMaxPings)
            try container.encodeIfPresent(cacheKeepalivePauseOnBattery, forKey: .cacheKeepalivePauseOnBattery)
            try container.encodeIfPresent(cacheKeepaliveMinContextTokens, forKey: .cacheKeepaliveMinContextTokens)
            try container.encodeIfPresent(agyIslandQuestionReplyEnabled, forKey: .agyIslandQuestionReplyEnabled)
            try container.encodeIfPresent(immuneRuleModes, forKey: .immuneRuleModes)
            try container.encodeIfPresent(steeringAutonomyMode, forKey: .steeringAutonomyMode)
            try container.encodeIfPresent(trustedProjects, forKey: .trustedProjects)
            try container.encodeIfPresent(dangerousCommandExcludeProjects, forKey: .dangerousCommandExcludeProjects)
            try container.encodeIfPresent(gitPushAndReleaseExcludeProjects, forKey: .gitPushAndReleaseExcludeProjects)
        case let .headlessSteerEnqueue(requestId, cwd, sessionId, mode, message, attachments, terminateStalledProcess):
            try container.encode("headless_steer_enqueue", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            try container.encodeIfPresent(sessionId, forKey: .sessionId)
            try container.encode(mode, forKey: .mode)
            try container.encode(message, forKey: .message)
            if let attachments, !attachments.isEmpty {
                try container.encode(attachments, forKey: .attachments)
            }
            try container.encodeIfPresent(terminateStalledProcess, forKey: .terminateStalledProcess)
        case let .headlessSteerClear(requestId, cwd, sessionId):
            try container.encode("headless_steer_clear", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            if let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !trimmedSessionId.isEmpty {
                try container.encode(trimmedSessionId, forKey: .sessionId)
            }
        case let .sessionForceSettle(requestId, cwd, sessionId, reason):
            try container.encode("session_force_settle", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            if let trimmedSessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !trimmedSessionId.isEmpty {
                try container.encode(trimmedSessionId, forKey: .sessionId)
            }
            if let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines),
               !trimmedReason.isEmpty {
                try container.encode(trimmedReason, forKey: .reason)
            }
        case let .orchestratorPostComment(requestId, provider, issueId, cwd, content, attachments):
            try container.encode("orchestrator_post_comment", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(provider, forKey: .provider)
            try container.encode(issueId, forKey: .issueId)
            try container.encodeIfPresent(cwd, forKey: .cwd)
            try container.encode(content, forKey: .content)
            if let attachments, !attachments.isEmpty {
                try container.encode(attachments, forKey: .attachments)
            }
        case .approvalAuditRefresh:
            try container.encode("approval_audit_refresh", forKey: .type)
        case let .revokeAlwaysAllowRule(sessionId, ruleKey, clearAll):
            try container.encode("revoke_always_allow_rule", forKey: .type)
            try container.encodeIfPresent(sessionId, forKey: .sessionId)
            try container.encodeIfPresent(ruleKey, forKey: .ruleKey)
            try container.encode(clearAll, forKey: .clearAll)
        case let .rollbackWaveCheckpoint(requestId, cwd, waveId, checkpointId, filePaths, reason):
            try container.encode("rollback_wave_checkpoint", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            try container.encode(waveId, forKey: .waveId)
            try container.encodeIfPresent(checkpointId, forKey: .checkpointId)
            try container.encodeIfPresent(filePaths, forKey: .filePaths)
            if let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines),
               !trimmedReason.isEmpty {
                try container.encode(trimmedReason, forKey: .reason)
            }
        case let .undoWaveRollback(requestId, cwd, waveId, checkpointId):
            try container.encode("undo_wave_rollback", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            try container.encode(waveId, forKey: .waveId)
            try container.encodeIfPresent(checkpointId, forKey: .checkpointId)
        case let .policyRuleUpsert(scope, cwd, ruleId, pattern, action, reason, enabled, excludeProjects):
            try container.encode("policy_rule_upsert", forKey: .type)
            try container.encode(scope, forKey: .scope)
            try container.encodeIfPresent(cwd, forKey: .cwd)
            try container.encodeIfPresent(ruleId, forKey: .ruleId)
            try container.encode(pattern, forKey: .pattern)
            try container.encode(action, forKey: .action)
            try container.encode(reason, forKey: .reason)
            try container.encodeIfPresent(enabled, forKey: .enabled)
            try container.encodeIfPresent(excludeProjects, forKey: .excludeProjects)
        case let .policyRuleDelete(filePath, ruleId):
            try container.encode("policy_rule_delete", forKey: .type)
            try container.encode(filePath, forKey: .filePath)
            try container.encode(ruleId, forKey: .ruleId)
        case let .policyCodeRuleUpsert(
            scope,
            cwd,
            ruleId,
            files,
            exclude,
            forbidPattern,
            forbidImportsFrom,
            commentPolicy,
            protectPath,
            ignoreCommentLines,
            severity,
            reason,
            fixHint,
            enabled,
            excludeProjects
        ):
            try container.encode("policy_code_rule_upsert", forKey: .type)
            try container.encode(scope, forKey: .scope)
            try container.encodeIfPresent(cwd, forKey: .cwd)
            try container.encodeIfPresent(ruleId, forKey: .ruleId)
            try container.encode(files, forKey: .files)
            if let exclude, !exclude.isEmpty {
                try container.encode(exclude, forKey: .exclude)
            }
            try container.encodeIfPresent(forbidPattern, forKey: .forbidPattern)
            if let forbidImportsFrom, !forbidImportsFrom.isEmpty {
                try container.encode(forbidImportsFrom, forKey: .forbidImportsFrom)
            }
            try container.encodeIfPresent(commentPolicy, forKey: .commentPolicy)
            try container.encode(protectPath, forKey: .protectPath)
            try container.encode(ignoreCommentLines, forKey: .ignoreCommentLines)
            try container.encode(severity, forKey: .severity)
            try container.encode(reason, forKey: .reason)
            try container.encodeIfPresent(fixHint, forKey: .fixHint)
            try container.encodeIfPresent(enabled, forKey: .enabled)
            try container.encodeIfPresent(excludeProjects, forKey: .excludeProjects)
        case let .policyCodeRuleDelete(filePath, ruleId):
            try container.encode("policy_code_rule_delete", forKey: .type)
            try container.encode(filePath, forKey: .filePath)
            try container.encode(ruleId, forKey: .ruleId)
        case let .policyDeliveryContractUpsert(
            scope,
            cwd,
            ruleId,
            whenModified,
            exclude,
            requireVerify,
            label,
            verifyHint,
            enabled,
            excludeProjects
        ):
            try container.encode("policy_delivery_contract_upsert", forKey: .type)
            try container.encode(scope, forKey: .scope)
            try container.encodeIfPresent(cwd, forKey: .cwd)
            try container.encodeIfPresent(ruleId, forKey: .ruleId)
            try container.encode(whenModified, forKey: .whenModified)
            if let exclude, !exclude.isEmpty {
                try container.encode(exclude, forKey: .exclude)
            }
            try container.encode(requireVerify, forKey: .requireVerify)
            try container.encode(label, forKey: .label)
            try container.encode(verifyHint, forKey: .verifyHint)
            try container.encodeIfPresent(enabled, forKey: .enabled)
            try container.encodeIfPresent(excludeProjects, forKey: .excludeProjects)
        case let .policyDeliveryContractDelete(filePath, ruleId):
            try container.encode("policy_delivery_contract_delete", forKey: .type)
            try container.encode(filePath, forKey: .filePath)
            try container.encode(ruleId, forKey: .ruleId)
        case let .recordLiveCorrection(kind, agent, cwd, projectName, title, detail, command, reason, sessionId):
            try container.encode("record_live_correction", forKey: .type)
            try container.encode(kind, forKey: .kind)
            try container.encode(agent, forKey: .agent)
            try container.encodeIfPresent(cwd, forKey: .cwd)
            try container.encodeIfPresent(projectName, forKey: .projectName)
            try container.encode(title, forKey: .title)
            try container.encodeIfPresent(detail, forKey: .detail)
            try container.encodeIfPresent(command, forKey: .command)
            try container.encodeIfPresent(reason, forKey: .reason)
            try container.encodeIfPresent(sessionId, forKey: .sessionId)
        case let .notifyConfigGet(requestId):
            try container.encode("notify_config_get", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
        case let .notifyConfigUpdate(requestId, config):
            try container.encode("notify_config_update", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(config, forKey: .config)
        case let .notifyTest(requestId, channelId):
            try container.encode("notify_test", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encodeIfPresent(channelId, forKey: .channelId)
        case let .worktreeCreate(requestId, repoRoot, baseRef, branchSlug, targetDir):
            try container.encode("worktree_create", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(repoRoot, forKey: .repoRoot)
            try container.encodeIfPresent(baseRef, forKey: .baseRef)
            try container.encode(branchSlug, forKey: .branchSlug)
            try container.encodeIfPresent(targetDir, forKey: .targetDir)
        case let .worktreeInspect(requestId, worktreePath, baseRef):
            try container.encode("worktree_inspect", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(worktreePath, forKey: .worktreePath)
            try container.encodeIfPresent(baseRef, forKey: .baseRef)
        case let .worktreeMergeBack(requestId, mainRepoRoot, worktreePath, branch, strategy):
            try container.encode("worktree_merge_back", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(mainRepoRoot, forKey: .mainRepoRoot)
            try container.encode(worktreePath, forKey: .worktreePath)
            try container.encode(branch, forKey: .branch)
            try container.encode(strategy, forKey: .strategy)
        case let .worktreeRemove(requestId, mainRepoRoot, worktreePath, deleteBranch, force):
            try container.encode("worktree_remove", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(mainRepoRoot, forKey: .mainRepoRoot)
            try container.encode(worktreePath, forKey: .worktreePath)
            try container.encode(deleteBranch, forKey: .deleteBranch)
            try container.encode(force, forKey: .force)
        case let .focusFilterUpdate(focusMineOnly, claimedKeys):
            try container.encode("focus_filter_update", forKey: .type)
            try container.encode(focusMineOnly, forKey: .focusMineOnly)
            try container.encode(claimedKeys, forKey: .claimedKeys)
        case let .distillPolicyUpdate(patch):
            try container.encode("distill_policy_update", forKey: .type)
            try container.encode(patch, forKey: .patch)
        case let .distillScanNow(includeSemanticJudge):
            try container.encode("distill_scan_now", forKey: .type)
            try container.encode(includeSemanticJudge, forKey: .includeSemanticJudge)
        case let .distillRescueRejected(fingerprint):
            try container.encode("distill_rescue_rejected", forKey: .type)
            try container.encode(fingerprint, forKey: .fingerprint)
        case .dismissMigrationNotice:
            try container.encode("dismiss_migration_notice", forKey: .type)
        case let .liveDistillAction(promptId, action, dismissReason):
            try container.encode("live_distill_action", forKey: .type)
            try container.encode(promptId, forKey: .promptId)
            try container.encode(action, forKey: .action)
            try container.encodeIfPresent(dismissReason, forKey: .dismissReason)
        case let .distillMarkSeen(candidateIds):
            try container.encode("distill_mark_seen", forKey: .type)
            try container.encodeIfPresent(candidateIds, forKey: .candidateIds)
        case let .legacyAuditAction(assetId, code, action, narrowPattern):
            try container.encode("legacy_audit_action", forKey: .type)
            try container.encode(assetId, forKey: .assetId)
            try container.encode(code, forKey: .code)
            try container.encode(action, forKey: .action)
            if action == "narrow",
               let narrowPattern,
               !narrowPattern.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try container.encode(narrowPattern, forKey: .narrowPattern)
            }
        case let .distillDisableAsset(assetId):
            try container.encode("distill_disable_asset", forKey: .type)
            try container.encode(assetId, forKey: .assetId)
        case let .distillEvolveSkill(assetId, action):
            try container.encode("distill_evolve_skill", forKey: .type)
            try container.encode(assetId, forKey: .assetId)
            try container.encode(action.rawValue, forKey: .action)
        case let .distillPromoteAssetGlobal(assetId):
            try container.encode("distill_promote_asset_global", forKey: .type)
            try container.encode(assetId, forKey: .assetId)
        case let .distillDemoteAssetProject(assetId):
            try container.encode("distill_demote_asset_project", forKey: .type)
            try container.encode(assetId, forKey: .assetId)
        case .retrospectiveList:
            try container.encode("retrospective_list", forKey: .type)
        case let .retrospectiveRun(projectKey, force):
            try container.encode("retrospective_run", forKey: .type)
            try container.encode(projectKey, forKey: .projectKey)
            try container.encodeIfPresent(force, forKey: .force)
        case let .retrospectiveDecideItem(projectKey, itemId, action):
            try container.encode("retrospective_decide_item", forKey: .type)
            try container.encode(projectKey, forKey: .projectKey)
            try container.encode(itemId, forKey: .itemId)
            try container.encode(action.rawValue, forKey: .action)
        case let .llmUsageAuditGet(limit):
            try container.encode("llm_usage_audit_get", forKey: .type)
            try container.encodeIfPresent(limit, forKey: .limit)
        case let .immuneTraceGet(requestId, traceId):
            try container.encode("immune_trace_get", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(traceId, forKey: .traceId)
        case let .immuneTraceFeedback(requestId, traceId, feedback, note):
            try container.encode("immune_trace_feedback", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(traceId, forKey: .traceId)
            try container.encode(feedback, forKey: .feedback)
            try container.encodeIfPresent(note, forKey: .note)
        case let .checklistWaive(requestId, sessionId, waveId, itemIds, waiveAll, note):
            try container.encode("checklist_waive", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encodeIfPresent(waveId, forKey: .waveId)
            try container.encodeIfPresent(itemIds, forKey: .itemIds)
            if waiveAll {
                try container.encode(true, forKey: .waiveAll)
            }
            try container.encodeIfPresent(note, forKey: .note)
        case let .contextAblationScan(requestId, windowDays):
            try container.encode("context_ablation_scan", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encodeIfPresent(windowDays, forKey: .windowDays)
        case let .contextAblationArchive(requestId, assetId):
            try container.encode("context_ablation_archive", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(assetId, forKey: .assetId)
        case let .contextAblationRestore(requestId, assetId):
            try container.encode("context_ablation_restore", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(assetId, forKey: .assetId)
        case let .hygieneSessionAudit(requestId, sinceDays):
            try container.encode("hygiene_session_audit", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encodeIfPresent(sinceDays, forKey: .sinceDays)
        case let .immuneAuditSummary(requestId, sinceDays):
            try container.encode("immune_audit_summary", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encodeIfPresent(sinceDays, forKey: .sinceDays)
        case let .flightTimelineList(requestId, cwd, waveId, sessionId, limit):
            try container.encode("flight_timeline_list", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            try container.encodeIfPresent(waveId, forKey: .waveId)
            try container.encodeIfPresent(sessionId, forKey: .sessionId)
            try container.encodeIfPresent(limit, forKey: .limit)
        case let .flightAnchorDiff(requestId, cwd, checkpointId, compareToCheckpointId):
            try container.encode("flight_anchor_diff", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            try container.encode(checkpointId, forKey: .checkpointId)
            try container.encodeIfPresent(compareToCheckpointId, forKey: .compareToCheckpointId)
        case let .flightRollbackAnchor(requestId, cwd, checkpointId, waveId, filePaths, reason, allowPeerOverlap):
            try container.encode("flight_rollback_anchor", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(cwd, forKey: .cwd)
            try container.encode(checkpointId, forKey: .checkpointId)
            try container.encodeIfPresent(waveId, forKey: .waveId)
            try container.encodeIfPresent(filePaths, forKey: .filePaths)
            if let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines),
               !trimmedReason.isEmpty {
                try container.encode(trimmedReason, forKey: .reason)
            }
            try container.encodeIfPresent(allowPeerOverlap, forKey: .allowPeerOverlap)
        case let .hygieneSnooze(requestId, sessionId, mode, turns, durationMs, contextFillRatio, traceId):
            try container.encode("hygiene_snooze", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(mode, forKey: .mode)
            try container.encodeIfPresent(turns, forKey: .turns)
            try container.encodeIfPresent(durationMs, forKey: .durationMs)
            try container.encodeIfPresent(contextFillRatio, forKey: .contextFillRatio)
            try container.encodeIfPresent(traceId, forKey: .traceId)
        case .contextPolicyGet:
            try container.encode("context_policy_get", forKey: .type)
        case let .contextPolicyUpdate(target, sourceId, preset, forceTakeover):
            try container.encode("context_policy_update", forKey: .type)
            try container.encode(target, forKey: .target)
            try container.encodeIfPresent(sourceId, forKey: .sourceId)
            try container.encode(preset, forKey: .preset)
            try container.encodeIfPresent(forceTakeover, forKey: .forceTakeover)
        case let .contextPolicyResetAgent(sourceId):
            try container.encode("context_policy_reset_agent", forKey: .type)
            try container.encode(sourceId, forKey: .sourceId)
        case let .contextPolicyAdoptExternal(sourceId):
            try container.encode("context_policy_adopt_external", forKey: .type)
            try container.encode(sourceId, forKey: .sourceId)
        case let .autoCompactAuditGet(windowDays, limit):
            try container.encode("auto_compact_audit_get", forKey: .type)
            try container.encodeIfPresent(windowDays, forKey: .windowDays)
            try container.encodeIfPresent(limit, forKey: .limit)
        case .autoCompactAuditClear:
            try container.encode("auto_compact_audit_clear", forKey: .type)
        case let .cacheKeepaliveAuditGet(windowDays, limit):
            try container.encode("cache_keepalive_audit_get", forKey: .type)
            try container.encodeIfPresent(windowDays, forKey: .windowDays)
            try container.encodeIfPresent(limit, forKey: .limit)
        case .cacheKeepaliveAuditClear:
            try container.encode("cache_keepalive_audit_clear", forKey: .type)
        case let .cacheKeepaliveSidecarInstall(uninstall):
            try container.encode("cache_keepalive_sidecar_install", forKey: .type)
            try container.encodeIfPresent(uninstall, forKey: .uninstall)
        case .otlpReceiverGet:
            try container.encode("otlp_receiver_get", forKey: .type)
        case let .otlpReceiverConfig(enabled, port):
            try container.encode("otlp_receiver_config", forKey: .type)
            try container.encodeIfPresent(enabled, forKey: .enabled)
            try container.encodeIfPresent(port, forKey: .port)
        case let .otlpToolControl(toolId, action):
            try container.encode("otlp_tool_control", forKey: .type)
            try container.encode(toolId, forKey: .toolId)
            try container.encode(action, forKey: .action)
        case .localHooksRefresh:
            try container.encode("local_hooks_refresh", forKey: .type)
        case let .localHooksMutate(hookId, action):
            try container.encode("local_hooks_mutate", forKey: .type)
            try container.encode(hookId, forKey: .hookId)
            try container.encode(action.rawValue, forKey: .action)
        case let .btwAsk(requestId, waveId, sessionId, question, history):
            try container.encode("btw_ask", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(waveId, forKey: .waveId)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(question, forKey: .question)
            try container.encodeIfPresent(history, forKey: .history)
        case let .btwAskCancel(requestId, waveId):
            try container.encode("btw_ask_cancel", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encodeIfPresent(waveId, forKey: .waveId)
        case let .commandSloSuppress(requestId, sessionId, commandKey, projectCwd, mode, durationMs):
            try container.encode("command_slo_suppress", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encodeIfPresent(sessionId, forKey: .sessionId)
            try container.encode(commandKey, forKey: .commandKey)
            try container.encodeIfPresent(projectCwd, forKey: .projectCwd)
            try container.encode(mode.rawValue, forKey: .mode)
            try container.encodeIfPresent(durationMs, forKey: .durationMs)
        case let .commandSloConfigGet(requestId):
            try container.encode("command_slo_config_get", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
        case let .commandSloSetSensitivity(requestId, sensitivity):
            try container.encode("command_slo_set_sensitivity", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encode(sensitivity.rawValue, forKey: .sensitivity)
        case let .commandSloRemoveOverride(requestId, key, clearAll):
            try container.encode("command_slo_remove_override", forKey: .type)
            try container.encodeIfPresent(requestId, forKey: .requestId)
            try container.encodeIfPresent(key, forKey: .key)
            try container.encodeIfPresent(clearAll, forKey: .clearAll)
        case let .hostPresenceUpdate(isSleeping, isScreenLocked, isLowPowerMode, isOnBattery):
            try container.encode("host_presence_update", forKey: .type)
            try container.encode(isSleeping, forKey: .isSleeping)
            try container.encode(isScreenLocked, forKey: .isScreenLocked)
            try container.encode(isLowPowerMode, forKey: .isLowPowerMode)
            try container.encode(isOnBattery, forKey: .isOnBattery)
        case let .cacheKeepaliveSessionToggle(sessionId, paused):
            try container.encode("cache_keepalive_session_toggle", forKey: .type)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(paused, forKey: .paused)
        }
    }
}
