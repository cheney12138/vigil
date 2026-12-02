import Foundation

// ============================================================================
// Canonical IPC & Projection Models (1:1 aligned with src/domain/types.ts & src/ports/live.ts)
// ============================================================================

public enum HealthLevel: String, Codable, Sendable, Equatable {
    case healthy
    case watch
    case alert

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
/// 只由 daemon 下发「项目源码文件」，`/tmp/*.png` 这类噪音在 UI 侧还会再过滤一次。
public struct FileChangeSummary: Codable, Sendable, Identifiable, Equatable {
    public var id: String { path }

    public let path: String
    public let addedLines: Int
    public let removedLines: Int
    public let symbols: [String]
    public let editCount: Int
    public let fromGit: Bool?

    public init(
        path: String,
        addedLines: Int,
        removedLines: Int,
        symbols: [String] = [],
        editCount: Int = 0,
        fromGit: Bool? = nil
    ) {
        self.path = path
        self.addedLines = addedLines
        self.removedLines = removedLines
        self.symbols = symbols
        self.editCount = editCount
        self.fromGit = fromGit
    }

    private enum CodingKeys: String, CodingKey {
        case path, addedLines, removedLines, symbols, editCount, fromGit
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = container.tolerant(String.self, forKey: .path) ?? ""
        addedLines = container.tolerant(Int.self, forKey: .addedLines) ?? 0
        removedLines = container.tolerant(Int.self, forKey: .removedLines) ?? 0
        symbols = container.tolerant([String].self, forKey: .symbols) ?? []
        editCount = container.tolerant(Int.self, forKey: .editCount) ?? 0
        fromGit = container.tolerant(Bool.self, forKey: .fromGit)
    }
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

    public init(
        verdict: String,
        summary: String,
        mutatedSourceFiles: Int,
        followUpPrompt: String? = nil,
        uncoveredStacks: [String]? = nil,
        gitReconciled: Bool? = nil,
        policyViolationCount: Int? = nil
    ) {
        self.verdict = verdict
        self.summary = summary
        self.mutatedSourceFiles = mutatedSourceFiles
        self.followUpPrompt = followUpPrompt
        self.uncoveredStacks = uncoveredStacks
        self.gitReconciled = gitReconciled
        self.policyViolationCount = policyViolationCount
    }

    private enum CodingKeys: String, CodingKey {
        case verdict, summary, mutatedSourceFiles, followUpPrompt, uncoveredStacks, gitReconciled
        case policyViolationCount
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
    }

    public var parsedVerdict: DeliveryVerdict {
        DeliveryVerdict(rawValue: verdict) ?? .unknown
    }

    public var isVerifiedPass: Bool { verdict == "verified_pass" }
    public var isUnverifiedMutation: Bool { verdict == "unverified_mutation" }
    public var isFailingExit: Bool { verdict == "failing_exit" }
    public var isReadOnly: Bool { verdict == "read_only" }
    public var hasUncoveredStacks: Bool { !(uncoveredStacks ?? []).isEmpty }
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

    public init(
        code: String,
        severity: String,
        proactiveBanner: Bool,
        reason: String,
        steeringPrompt: String
    ) {
        self.code = code
        self.severity = severity
        self.proactiveBanner = proactiveBanner
        self.reason = reason
        self.steeringPrompt = steeringPrompt
    }

    private enum CodingKeys: String, CodingKey {
        case code, severity, proactiveBanner, reason, steeringPrompt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        code = container.tolerant(String.self, forKey: .code) ?? ""
        severity = container.tolerant(String.self, forKey: .severity) ?? "amber"
        proactiveBanner = container.tolerant(Bool.self, forKey: .proactiveBanner) ?? false
        reason = container.tolerant(String.self, forKey: .reason) ?? ""
        steeringPrompt = container.tolerant(String.self, forKey: .steeringPrompt) ?? ""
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
        errorMessage: String? = nil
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
    }

    private enum CodingKeys: String, CodingKey {
        case kind, blame, severity, label, reason, resumePrompt
        case model, provider, stopReason, outputTokens, totalTokens, errorMessage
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
    }

    public var isLlmFault: Bool { blame == "llm" }
    public var isRed: Bool { severity == "red" }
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
        id = try container.decode(String.self, forKey: .id)
        turnIndex = try container.decode(Int.self, forKey: .turnIndex)
        userPrompt = try container.decode(String.self, forKey: .userPrompt)
        startedAt = try container.decode(Double.self, forKey: .startedAt)
        endedAt = try container.decodeIfPresent(Double.self, forKey: .endedAt)
        isRunning = try container.decode(Bool.self, forKey: .isRunning)
        dominantPhase = try container.decode(EpisodePhase.self, forKey: .dominantPhase)
        evidenceLevel = try container.decode(EvidenceLevel.self, forKey: .evidenceLevel)
        microSteps = try container.decode([TurnMicroStep].self, forKey: .microSteps)
        episodeIds = try container.decode([String].self, forKey: .episodeIds)
        representativeEpisodeId = try container.decode(String.self, forKey: .representativeEpisodeId)
        actionCount = try container.decode(Int.self, forKey: .actionCount)
        mutationCount = try container.decode(Int.self, forKey: .mutationCount)
        verifyPassCount = try container.decode(Int.self, forKey: .verifyPassCount)
        verifyFailCount = try container.decode(Int.self, forKey: .verifyFailCount)
        probeCount = try container.decode(Int.self, forKey: .probeCount)
        toolsUsed = try container.decode([String: Int].self, forKey: .toolsUsed)
        touchedFiles = try container.decode([String].self, forKey: .touchedFiles)
        inspectedFiles = try container.decode([String].self, forKey: .inspectedFiles)
        activeAlertCount = try container.decode(Int.self, forKey: .activeAlertCount)
        contentHash = try container.decode(String.self, forKey: .contentHash)
        timeline = try container.decodeIfPresent([TurnTimelineStep].self, forKey: .timeline)
        codeChanges = try container.decodeIfPresent([FileChangeSummary].self, forKey: .codeChanges)
        subagents = try container.decodeIfPresent([SubagentActivity].self, forKey: .subagents)
        currentStepStartedAt = try container.decodeIfPresent(Double.self, forKey: .currentStepStartedAt)
        currentStepLabel = try container.decodeIfPresent(String.self, forKey: .currentStepLabel)
        liveProgressNote = try container.decodeIfPresent(String.self, forKey: .liveProgressNote)
        planSteps = try container.decodeIfPresent([PlanStepItem].self, forKey: .planSteps)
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

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        agentType = try container.decode(String.self, forKey: .agentType)
        cwd = try container.decode(String.self, forKey: .cwd)
        lifecycleState = try container.decode(LifecycleState.self, forKey: .lifecycleState)
        health = try container.decode(HealthLevel.self, forKey: .health)
        currentTurnPrompt = try container.decode(String.self, forKey: .currentTurnPrompt)
        episodes = try container.decode([Episode].self, forKey: .episodes)
        // 向后兼容：老版本 daemon 的快照里没有 turns / steeringGuidance。
        turns = try container.decodeIfPresent([TurnProjection].self, forKey: .turns) ?? []
        alerts = try container.decode([RuleAlert].self, forKey: .alerts)
        steeringGuidance = try container.decodeIfPresent(SteeringGuidance.self, forKey: .steeringGuidance)
        annotations = try container.decode([SemanticAnnotation].self, forKey: .annotations)
        summary = try container.decode(SessionSummary.self, forKey: .summary)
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
}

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
    public let projection: SessionProjection
}

// ============================================================================
// 项目级工作区 & 任务波次（WorkWave）
// ----------------------------------------------------------------------------
// 一个「工作区」= 一个项目目录；一个「任务波次」= 用户视角的一轮工作，
// 可能是单会话单轮（single_turn），也可能是主 Agent 并行派出的多个 worker
// （parallel_wave）。全部字段与 src/domain/types.ts 1:1 对齐，且逐字段宽容解码，
// 任何缺字段 / 未来新增字段都不会把整帧快照打挂。
// ============================================================================

extension KeyedDecodingContainer {
    /// 宽容解码：缺字段、类型不认识、枚举 rawValue 未来新增 → 一律回落 nil。
    fileprivate func tolerant<T: Decodable>(_ type: T.Type, forKey key: Key) -> T? {
        guard let value = try? decodeIfPresent(type, forKey: key) else { return nil }
        return value
    }
}

public enum WorkWaveMode: String, Codable, Sendable, Equatable {
    case singleTurn = "single_turn"
    case parallelWave = "parallel_wave"

    public var label: String {
        switch self {
        case .singleTurn: return "单轮任务"
        case .parallelWave: return "并行波次"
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

    private enum CodingKeys: String, CodingKey {
        case sessionId, agentType, role, roleTitle, promptSnippet, liveState, isRunning, health
        case evidenceLevel, turnId, representativeEpisodeId, stageTitle, whatChanged
        case decisionNote, cacheHit, startedAt, endedAt, actionCount, mutationCount
        case verifyPassCount, verifyFailCount, microSteps, touchedFiles, inspectedFiles
        case steeringGuidance
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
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
    }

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
    /// 本波次是否已有「落地」的 AI 解读（DeepSeek 叙事）。
    /// - `true`：`title` / `summary` / `decisionNote` 是 AI 产出的真实解读；
    /// - `false` / `nil`：仍是 0-Token 本地模式（旧版 daemon 完全不发该字段），
    ///   此时 `title` 往往只是复读用户提问，UI 绝不能据此声称「已解读」。
    public let hasAiNarrative: Bool?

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
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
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

    /// 卡片内是否确实渲染了红色级异常（硬不变量：顶栏/刘海亮红点 ⇔ 点进卡片必有红框解释）。
    public func hasVisibleRedAlert(workspaceHasConflicts: Bool = false) -> Bool {
        if isRunning {
            if workspaceHasConflicts || !(fileConflicts ?? []).isEmpty { return true }
            if (policyViolations ?? []).contains(where: \.isRed) { return true }
            if activeGuardrail?.isRed == true { return true }
            return false
        }
        if activeGuardrail?.code == "stalled" { return true }
        if deliveryReceipt?.isFailingExit == true { return true }
        if let attr = stopAttribution, attr.isLlmFault && attr.isRed { return true }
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
        return false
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
        gitSummary: WorkspaceGitSummary? = nil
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
    }

    private enum CodingKeys: String, CodingKey {
        case id, projectName, cwd, agentTypes, primarySessionId, isBusy, activeWorkerCount
        case totalSessionCount, health, lastActivityAt, headline, waves, steeringGuidance
        case activeAlertBanner, fileConflicts, activeConflictPrompt, gitSummary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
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
    /// `kind == .question` 时有值：一道或多道题。
    public let questions: [InteractionQuestionItem]?

    private enum CodingKeys: String, CodingKey {
        case requestId, kind, agentType, sessionId, cwd, projectName, toolName
        case createdAt, expiresAt, command, reason, questions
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
        questions: [InteractionQuestionItem]? = nil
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
        self.questions = questions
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
        questions = container.tolerant([InteractionQuestionItem].self, forKey: .questions)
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
    case deny
    case answer
    /// 交回原窗口（终端 / AGY 原生弹窗）处理，灵动岛只做「提醒 + 一键退让」。
    case fallbackNative = "fallback_native"

    public var label: String {
        switch self {
        case .allow: return "允许执行"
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

    private enum CodingKeys: String, CodingKey {
        case requestId, action, reason, answers
    }

    public init(
        requestId: String,
        action: InteractionAction,
        reason: String? = nil,
        answers: [InteractionAnswer]? = nil
    ) {
        self.requestId = requestId
        self.action = action
        self.reason = reason
        self.answers = answers
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requestId = container.tolerant(String.self, forKey: .requestId) ?? ""
        action = container.tolerant(InteractionAction.self, forKey: .action) ?? .fallbackNative
        reason = container.tolerant(String.self, forKey: .reason)
        answers = container.tolerant([InteractionAnswer].self, forKey: .answers)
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
        case .l1Rule: return "AGENTS.md 规则"
        case .featureBrief: return "需求对齐手册"
        case .l2Skill: return "SKILL 脚手架"
        case .l3Hook: return "门禁拦截规则"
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

    private enum CodingKeys: String, CodingKey {
        case id, fingerprint, source, tier, exportKind, scope, projectName, projectCwd
        case featureKey, categoryLabel, title, draftContent, targetPath, displayTargetPath
        case writeMode, previewDiff, canWrite, targetOptions, hitCount, distinctSessionCount
        case totalFollowupTokens, confidence, latestAt, evidences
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
        evidences: [AssetEvidenceSnippet] = []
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
        categoryLabel = container.tolerant(String.self, forKey: .categoryLabel) ?? "经验沉淀"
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
    }
}

public enum AssetDecisionAction: String, Codable, Sendable, Equatable {
    case promote
    case dismiss

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AssetDecisionAction(rawValue: raw) ?? .dismiss
    }
}

public struct AssetDecisionRequest: Codable, Sendable, Equatable {
    public let candidateId: String
    public let action: AssetDecisionAction
    public let targetOptionId: String?

    public init(candidateId: String, action: AssetDecisionAction, targetOptionId: String? = nil) {
        self.candidateId = candidateId
        self.action = action
        self.targetOptionId = targetOptionId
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
// NDJSON IPC Wire Messages
// ============================================================================

public enum IpcServerMessage: Sendable, Equatable {
    case snapshot(
        sessions: [LiveSessionSnapshot],
        workspaces: [WorkspaceSummary]?,
        llmUsage: LlmUsageSummary?,
        pendingInteractions: [InteractionRequest]?,
        notch: NotchPillState?,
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
        ts: Double
    )
}

extension IpcServerMessage: Decodable {
    private enum CodingKeys: String, CodingKey {
        case type, sessions, session, sessionId, requestType, ok, detail, message, ts, llmUsage
        case workspaces, pendingInteractions, notch, request, requestId, action, response
        case assetCandidates, lastDecision
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        let ts = try container.decodeIfPresent(Double.self, forKey: .ts) ?? 0
        switch type {
        // workspaces 为 v0.5 新增：旧版 daemon 完全不发该字段，decodeIfPresent 保持向后兼容。
        case "snapshot":
            let sessions = try container.decode([LiveSessionSnapshot].self, forKey: .sessions)
            let workspaces = container.tolerant([WorkspaceSummary].self, forKey: .workspaces)
            let llmUsage = try container.decodeIfPresent(LlmUsageSummary.self, forKey: .llmUsage)
            // v0.9：旧版 daemon 完全不发该字段 → nil（保持已有待处理队列不动）。
            let pending = container.tolerant([InteractionRequest].self, forKey: .pendingInteractions)
            let notch = container.tolerant(NotchPillState.self, forKey: .notch)
            self = .snapshot(
                sessions: sessions,
                workspaces: workspaces,
                llmUsage: llmUsage,
                pendingInteractions: pending,
                notch: notch,
                ts: ts
            )
        case "session_update":
            let session = try container.decode(LiveSessionSnapshot.self, forKey: .session)
            let workspaces = container.tolerant([WorkspaceSummary].self, forKey: .workspaces)
            let llmUsage = try container.decodeIfPresent(LlmUsageSummary.self, forKey: .llmUsage)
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
            let detail = try container.decodeIfPresent(String.self, forKey: .detail)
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
            let candidates = container.tolerant([AssetCandidate].self, forKey: .assetCandidates) ?? []
            let lastDecision = container.tolerant(AssetDecisionResult.self, forKey: .lastDecision)
            self = .assetCandidatesUpdate(
                assetCandidates: candidates,
                lastDecision: lastDecision,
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

    private enum CodingKeys: String, CodingKey {
        case type, ts, sessionId, episodeId, turnId, response, decision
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
        }
    }
}
