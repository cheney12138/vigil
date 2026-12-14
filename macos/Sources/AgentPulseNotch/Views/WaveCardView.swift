import SwiftUI
import Foundation
import AppKit

// ============================================================================
// WaveCard — 统一任务卡（single_turn 与 parallel_wave 共用同一套人话结构）
// ----------------------------------------------------------------------------
// 一张卡从上到下永远只有这 7 层，同一句话绝不重复出现：
//   ① 头部：品牌 Logo + 一枚极简状态标签（进行中·2m14s / ⚠卡住 / ✗报错循环 /
//      ✓已完成·1m30s）+ 右侧唯一一个「解读 / 重新解读」按钮；
//   ② 我交代了什么：用户中文原话，卡片主标题（最多 2 行）；
//   ③ 内嵌告警条（v0.8）：红/琥珀左竖线 + 一句具体原因（同一报错连续重试 3 次 /
//      当前步骤长时间无响应 / 等待你确认操作）+ 有纠偏指令时一枚小巧复制按钮；
//      健康卡片零占位，绝不再独立成半屏大卡；
//   ④ 具象关键节点：timeline（进行中最后 5 条 / 已结束先看 3 条再展开），
//      正在跑的节点用 TimelineView 秒级跳动「已耗时」，超过 120s 转琥珀色提示可能卡住；
//   ⑤ 0-Token 代码级改动：codeChanges 折叠区（文件名 + 增删行 + 符号名），
//      彻底过滤 /tmp 截图这类噪音；焦点卡默认展开前 3 个文件、最多 8 个，
//      焦点卡默认展开、历史卡默认收起；增删行为 0 时绝不渲染 `+0 -0`；
//   ⑥ 子任务：childWorkers + 内置 subagents 合并成一条干净的折叠文件夹区；
//   ⑦ 结论：AI 解读（实质改动 / 关键取舍 + 角落一枚极简 DeepSeek 标记）
//      或一行绿色 ✓ 交付结论。
//
// macOS 26 避坑：不使用 .blur(...) / .compositingGroup()；过渡只用 opacity + spring；
// 内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

enum WaveStatusKind {
    case executingTool
    case thinking
    case compacting
    case running
    case stalled
    case waitingUser
    case aborted
    case failingLoop
    case verifiedPass
    case sandboxBlocked
    case unverifiedMutation
    case failingExit
    case llmStopError
    case llmSilentStop
    case done

    var isActiveRunning: Bool {
        switch self {
        case .executingTool, .thinking, .compacting, .running: return true
        case .stalled, .waitingUser, .aborted, .failingLoop,
             .verifiedPass, .sandboxBlocked, .unverifiedMutation, .failingExit,
             .llmStopError, .llmSilentStop, .done:
            return false
        }
    }
}

struct WaveCard: View {
    let store: PulseStore
    let wave: WorkWave
    /// 焦点卡（当前最该看的那一张）：代码改动默认展开前 3 个文件，告警内嵌在卡片里。
    var isFocusCard: Bool = false
    /// 工作区级兜底告警：焦点波次自己没有文案时显示一次，避免告警被埋在折叠掉的更早波次里。
    var alertBannerFallback: String? = nil
    /// 工作区级兜底干预建议：焦点波次自己没有 steeringGuidance 时用。
    var guidanceFallback: SteeringGuidance? = nil
    /// 工作区级实时撞车详情（跨波次碰撞时把撞车徽标透传给子任务行，单活跃卡时并入统一异常面板）。
    var workspaceFileConflicts: [FileConflictDetail]? = nil
    var workspaceConflictPrompt: String? = nil
    /// 顶部工作区撞车横幅已展示时，抑制单波次护栏里重复的 `file_conflict` 告警条。
    var suppressFileConflictGuardrail: Bool = false
    /// 仅首位焦点卡允许承载 Step 1 / Step 2 气泡引导，防止多波次并行时重复弹出。
    var allowsOnboardingBubble: Bool = false
    /// 顶部 Multica 需求条正在展示的 Issue 编号与标题，用于卡片内去重（避免重复渲染编号/标题/外跳图标）。
    var multicaBannerIdentifier: String? = nil
    var multicaBannerTitle: String? = nil

    /// 已结束卡片执行步骤默认收起，需用户手动点击展开。
    @State private var timelineExpanded = false
    /// 代码改动折叠态：默认收起，需用户手动点击展开。
    @State private var codeChangesOverride: Bool?
    /// 焦点卡点了「展开其余 M 个文件」之后：展示到 8 个上限。
    @State private var codeChangesShowAll = false
    /// 子任务折叠态：默认收起，需用户手动点击展开。
    @State private var subtasksExpandedOverride: Bool?
    /// 长进度广播全文展开态（> 70 字时点击切换）。
    @State private var isProgressExpanded = false
    /// 结构化任务清单默认折叠（标题行已展示当前进行中步骤）。
    @State private var planStepsExpanded = false
    /// 当前波次正在请求 DeepSeek AI 解读。
    @State private var isDiagnosingThisWave = false
    @State private var diagnosisResetTask: Task<Void, Never>?
    /// 当前选中展开内联 Git Diff 的文件路径。
    @State private var selectedDiffPath: String?
    private enum InlineInputField: Hashable {
        case softSteering
        case followUpComment
    }

    private enum WorktreeConfirmMode {
        case mergeBack
        case remove
    }

    /// Phase 5 (S4): 无窗托管运行中实时纠偏 / 急停确认 / 结束态评论重跑内联状态。
    @State private var isSteeringMenuExpanded = false
    @State private var isEditingSoftSteering = false
    @State private var softSteeringText = ""
    @State private var isConfirmingHardBrake = false
    @State private var isEditingFollowUpComment = false
    @State private var followUpCommentText = ""
    @State private var worktreeConfirmMode: WorktreeConfirmMode? = nil
    @State private var deleteBranchOnRemove = true
    /// Session Hygiene 免疫追溯卡片内轻量展开态（按 traceId 索引）。
    @State private var expandedHygieneTraceId: String? = nil
    @FocusState private var focusedInlineField: InlineInputField?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// 只保留真正的项目源码文件扩展名（把 /tmp 截图、临时日志这类噪音挡在卡片外）。
    private static let sourceExtensions: Set<String> = [
        "swift", "m", "mm", "h", "ts", "tsx", "js", "jsx", "json", "md",
        "py", "go", "rs", "java", "kt", "kts", "c", "cc", "cpp", "hpp",
        "css", "scss", "html", "sh", "sql", "yml", "yaml", "toml",
    ]

    // MARK: - 派生：状态

    /// 头部状态标签：明确区分「执行工具」vs「LLM 思考中」vs「压缩上下文」vs 结束态四级交付结论。
    private var statusKind: WaveStatusKind {
        Self.resolveStatusKind(for: wave)
    }

    static func resolveStatusKind(for wave: WorkWave) -> WaveStatusKind {
        let states = wave.isRunning ? wave.activeWorkerStates : wave.workers.map(\.liveState)
        let hasHardStalledState = wave.health == .alert
            && (wave.workers.contains(where: \.isHardStalled)
                || (states.contains(.stalled) && !wave.workers.contains(where: \.isSoftSlow)))
        if wave.isRunning {
            if hasHardStalledState { return .stalled }
            if states.contains(.aborted) { return .aborted }
            if states.contains(.waitingUser) { return .waitingUser }
            if states.contains(.executingTool) { return .executingTool }
            if states.contains(.compacting) { return .compacting }
            if states.contains(.thinking) { return .thinking }
            if wave.workers.contains(where: \.isSoftSlow) { return .executingTool }
            return .running
        }
        if hasHardStalledState { return .stalled }
        if wave.deliveryReceipt?.isFailingExit == true { return .failingExit }
        if let attr = wave.stopAttribution, attr.isLlmFault {
            if attr.isCompletedBeforeStop {
                if wave.deliveryReceipt?.isVerifiedPass == true {
                    return .verifiedPass
                }
                return .llmSilentStop
            }
            return attr.isRed ? .llmStopError : .llmSilentStop
        }
        if wave.deliveryReceipt?.isSandboxBlocked == true { return .sandboxBlocked }
        if wave.deliveryReceipt?.isUnverifiedMutation == true { return .unverifiedMutation }
        if wave.deliveryReceipt?.isVerifiedPass == true { return .verifiedPass }
        if wave.stopAttribution?.kind == "user_aborted" { return .aborted }
        if wave.deliveryReceipt != nil { return .done }
        if states.contains(.aborted) { return .aborted }
        if wave.evidenceLevel == .failingLoop || wave.verifyFailCount > 0 { return .failingLoop }
        return .done
    }

    static func resolveStatusLabel(for wave: WorkWave) -> String {
        resolveStatusLabel(for: wave, kind: resolveStatusKind(for: wave))
    }

    static func shouldShowStatusTextLabel(for kind: WaveStatusKind) -> Bool {
        switch kind {
        case .verifiedPass, .done, .executingTool, .thinking, .running:
            return false
        case .waitingUser, .stalled, .aborted, .failingLoop, .failingExit,
             .unverifiedMutation, .sandboxBlocked, .llmStopError, .llmSilentStop, .compacting:
            return true
        }
    }

    private static func resolveStatusLabel(for wave: WorkWave, kind: WaveStatusKind) -> String {
        switch kind {
        case .executingTool: return "执行工具"
        case .thinking: return "LLM 思考中"
        case .compacting: return "压缩上下文"
        case .running: return "进行中"
        case .stalled: return "卡住"
        case .waitingUser: return "等待你确认"
        case .aborted: return "已中断"
        case .failingLoop: return "报错循环"
        case .verifiedPass: return "已实测通过"
        case .sandboxBlocked: return "沙箱受限"
        case .unverifiedMutation: return "未跑编译/测试"
        case .failingExit: return "结束（测试未通过）"
        case .llmStopError:
            let label = wave.stopAttribution?.label.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return label.isEmpty ? "LLM 接口报错" : label
        case .llmSilentStop:
            let label = wave.stopAttribution?.label.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return label.isEmpty ? "模型未执行动作提前结束" : label
        case .done: return "已完成"
        }
    }

    private var statusLabel: String {
        Self.resolveStatusLabel(for: wave, kind: statusKind)
    }

    private var statusIcon: String {
        switch statusKind {
        case .executingTool: return "wrench.and.screwdriver.fill"
        case .thinking: return "ellipsis.bubble"
        case .compacting: return "arrow.triangle.2.circlepath"
        case .running: return "circle.fill"
        case .stalled: return "exclamationmark.triangle.fill"
        case .waitingUser: return "hand.raised.fill"
        case .aborted: return "xmark.circle.fill"
        case .failingLoop: return "arrow.triangle.2.circlepath"
        case .verifiedPass: return "checkmark.seal.fill"
        case .sandboxBlocked: return "lock.shield.fill"
        case .unverifiedMutation: return "clock.badge.questionmark"
        case .failingExit: return "xmark.octagon.fill"
        case .llmStopError: return "bolt.slash.fill"
        case .llmSilentStop: return "exclamationmark.bubble.fill"
        case .done: return "checkmark.circle.fill"
        }
    }

    private var statusTint: Color {
        switch statusKind {
        case .executingTool, .verifiedPass: return PulsePalette.emerald
        case .thinking: return PulsePalette.violet
        case .compacting, .running: return PulsePalette.sky
        case .waitingUser: return PulsePalette.amber
        case .sandboxBlocked, .unverifiedMutation, .llmSilentStop: return PulsePalette.warn
        case .stalled, .aborted, .failingLoop, .failingExit, .llmStopError: return PulsePalette.coral
        case .done: return PulsePalette.secondaryText
        }
    }

    /// 头部品牌：主控 Agent（Gemini）优先，其次波次里第一个 Agent，兜底 Pi。
    private var headerAgentType: String {
        if let type = wave.orchestratorAgentType, !type.isEmpty { return type }
        if let worker = wave.orchestratorWorker { return worker.agentType }
        if let type = wave.agentTypes.first, !type.isEmpty { return type }
        if let worker = wave.workers.first { return worker.agentType }
        return "pi"
    }

    /// 正在跑的那一步的开始时间（毫秒）；缺失时回落到整波开始时间。
    private var liveStepStartedAt: Double {
        if let started = wave.currentStepStartedAt, started > 0 { return started }
        return wave.startedAt
    }

    // MARK: - 派生：文本与告警

    /// 我交代了什么：用户原话（旧版 daemon 没有 userPrompt 时回落到 title）。
    private var promptText: String? {
        readableWaveText(wave.userPrompt) ?? readableWaveText(wave.title)
    }

    private var multicaIssueTitle: String? {
        guard let raw = wave.multicaIssue?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var primaryHeadlineText: String? {
        multicaIssueTitle ?? promptText
    }

    /// 仅结构化 Multica Issue 标题（且不与顶部横幅重复时）才显示在卡片头部；
    /// 普通交互式会话一律返回 nil，避免用户输入提示词割裂手办与下文内容。
    static func resolveHeaderHeadline(
        for wave: WorkWave,
        bannerTitle: String?
    ) -> String? {
        guard let issueTitle = wave.multicaIssue?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
              !issueTitle.isEmpty,
              !shouldHideHeadlineAsDuplicate(headlineText: issueTitle, bannerTitle: bannerTitle) else {
            return nil
        }
        return issueTitle
    }

    private func multicaTriggerLine(issue: MulticaIssueContext, issueTitle: String) -> String? {
        guard let prompt = promptText,
              !prompt.isEmpty,
              !isDuplicateText(prompt, of: issueTitle),
              prompt != "处理新指派 Issue 任务" else {
            return nil
        }
        if prompt.hasPrefix("唤醒：") || prompt.hasPrefix("评论：") || prompt.hasPrefix("指派：") {
            return prompt
        }
        if let label = issue.triggerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            let prefix: String
            switch label {
            case "新评论", "由新评论触发": prefix = "评论"
            case "新指派", "新指派任务": prefix = "指派"
            case "定时唤醒": prefix = "唤醒"
            case "自动执行": prefix = "执行"
            default: prefix = label
            }
            return "\(prefix)：\(prompt)"
        }
        return prompt
    }

    private var alertBannerText: String? {
        if let own = readableWaveText(wave.activeAlertBanner ?? "") { return own }
        return readableWaveText(alertBannerFallback ?? "")
    }

    private var alertBannerIsCritical: Bool {
        switch statusKind {
        case .stalled, .aborted, .failingLoop, .failingExit, .llmStopError: return true
        case .executingTool, .thinking, .compacting, .running, .waitingUser,
             .verifiedPass, .sandboxBlocked, .unverifiedMutation, .llmSilentStop, .done:
            return false
        }
    }

    /// 干预建议：波次级优先，回落到工作区级。
    private var guidance: SteeringGuidance? {
        wave.steeringGuidance ?? guidanceFallback
    }

    /// 真正可复制的那条纠偏指令（空白字符串一律当作没有）。
    private var steeringPromptText: String? {
        guard let prompt = guidance?.steeringPrompt?
            .trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty else { return nil }
        return prompt
    }

    /// 内嵌告警条的一句话具体原因；健康卡片返回 nil（零占位，绝不占掉半张卡）。
    private var alertReason: String? {
        if let banner = alertBannerText { return banner }
        if let headline = readableWaveText(guidance?.headline ?? "") { return headline }
        switch statusKind {
        case .stalled: return "当前步骤长时间无响应"
        case .waitingUser: return "等待你确认操作"
        case .failingLoop: return repeatedFailureText
        case .aborted: return "任务已中断"
        case .executingTool, .thinking, .compacting, .running,
             .verifiedPass, .sandboxBlocked, .unverifiedMutation, .failingExit,
             .llmStopError, .llmSilentStop, .done:
            return nil
        }
    }

    /// 「同一报错连续重试 3 次」：优先用连续重复次数，其次用验证失败次数。
    private var repeatedFailureText: String {
        let repeats = allTimelineSteps.compactMap(\.count).max() ?? 0
        let times = max(repeats, wave.verifyFailCount)
        return times > 1 ? "同一报错连续重试 \(times) 次" : "同一报错反复重试"
    }

    /// 告警严重度：干预建议要打断 → 红；卡住 / 中断 / 报错循环 → 红；其余琥珀。
    private var alertIsCritical: Bool {
        if guidance?.decision.isUrgent == true { return true }
        return alertBannerIsCritical
    }

    // MARK: - 派生：timeline 与代码改动

    private var timelineSteps: [TurnTimelineStep] {
        (wave.timeline ?? []).compactMap { step in
            guard !singleLinePrompt(step.label).isEmpty || !(step.detail ?? "").isEmpty else {
                return nil
            }
            let normalizedLabel = Self.normalizedTimelineStepLabel(step.label)
            guard normalizedLabel != step.label else { return step }
            return TurnTimelineStep(
                id: step.id,
                ts: step.ts,
                kind: step.kind,
                label: normalizedLabel,
                detail: step.detail,
                status: step.status,
                count: step.count,
                durationMs: step.durationMs
            )
        }
    }

    /// daemon 没给 running 节点、但给了 currentStepLabel 时，合成一个实时跳动的当前步骤。
    private var liveTimelineRow: TurnTimelineStep? {
        guard wave.isRunning else { return nil }
        guard !timelineSteps.contains(where: \.isRunning) else { return nil }
        guard let rawLabel = readableWaveText(wave.currentStepLabel ?? "") else { return nil }
        let label = Self.normalizedTimelineStepLabel(rawLabel)
        let kind: String
        if label.contains("思考") || label.contains("压缩") {
            kind = "thinking"
        } else if label.contains("修改") {
            kind = "edit"
        } else if label.contains("子任务") {
            kind = "subagent"
        } else {
            kind = "command"
        }
        return TurnTimelineStep(
            id: "live-current-step",
            ts: wave.currentStepStartedAt ?? 0,
            kind: kind,
            label: label,
            status: "running"
        )
    }

    private var allTimelineSteps: [TurnTimelineStep] {
        var steps = timelineSteps
        if let live = liveTimelineRow { steps.append(live) }
        // 头部已经用「✨ LLM 思考中 · 总耗时」表达当前思考态；
        // 当最后一条 running 节点只是泛指的「思考与规划中」且与整波开始时间几乎重合（< 10s）时，
        // 不再重复占一行；若本步已与整波拉开 ≥ 10s，则保留该行以对比展示「本步 XXs」。
        if statusKind == .thinking {
            if let last = steps.last,
               last.isRunning,
               Self.isGenericThinkingLabel(last.label) {
                let stepStart = last.ts > 0 ? last.ts : liveStepStartedAt
                if wave.startedAt <= 0 || stepStart - wave.startedAt < 10_000 {
                    steps.removeLast()
                }
            }
            // 头部已明确处于思考态且无实锤在途工具时，剔除无具体目标文件的占位计时行（如「正在修改代码」/「正在检索代码」），
            // 避免下方出现与头部「LLM 思考中」矛盾的孤儿计时条。
            steps.removeAll { step in
                step.isRunning
                    && Self.isGenericToolPlaceholderLabel(step.label)
                    && (step.detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
        }
        return Self.deduplicatingLiveProgressNote(
            steps,
            liveProgressNote: wave.liveProgressNote,
            isRunning: wave.isRunning
        )
    }

    /// 当中间思考气泡（`liveProgressNote`）与时间线末尾 running/思考步正文一致或高度前缀重合时，
    /// 把时间线该行收口为简洁的「当前思考中」（保留本步耗时），避免同一句话紧邻着重复印两遍。
    static func deduplicatingLiveProgressNote(
        _ steps: [TurnTimelineStep],
        liveProgressNote: String?,
        isRunning: Bool
    ) -> [TurnTimelineStep] {
        guard isRunning,
              let rawNote = liveProgressNote?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawNote.isEmpty,
              let lastIndex = steps.indices.last else {
            return steps
        }
        let last = steps[lastIndex]
        let isRunningOrThinking = last.isRunning
            || last.kind == "thinking"
            || last.label.contains("思考")
        guard isRunningOrThinking else { return steps }

        let labelMatches = isSameOrPrefixIgnoringWhitespace(last.label, rawNote)
        let detailMatches = isSameOrPrefixIgnoringWhitespace(last.detail ?? "", rawNote)
        guard labelMatches || detailMatches else { return steps }

        var updated = steps
        let resolvedLabel = (labelMatches || isGenericThinkingLabel(last.label))
            ? "当前思考中"
            : last.label
        let resolvedDetail: String? = (detailMatches || labelMatches) ? nil : last.detail
        updated[lastIndex] = TurnTimelineStep(
            id: last.id,
            ts: last.ts,
            kind: labelMatches ? "thinking" : last.kind,
            label: resolvedLabel,
            detail: resolvedDetail,
            status: last.status,
            count: last.count,
            durationMs: last.durationMs
        )
        return updated
    }

    private static func isSameOrPrefixIgnoringWhitespace(_ lhs: String, _ rhs: String) -> Bool {
        let compact: (String) -> String = { raw in
            raw.components(separatedBy: .whitespacesAndNewlines)
                .joined()
                .replacingOccurrences(of: "…", with: "")
                .replacingOccurrences(of: "...", with: "")
        }
        let a = compact(lhs)
        let b = compact(rhs)
        guard !a.isEmpty, !b.isEmpty else { return false }
        if a == b { return true }
        let minLen = min(a.count, b.count)
        guard minLen >= 6 else { return false }
        return a.hasPrefix(b) || b.hasPrefix(a)
    }

    /// 把缺失目标文件路径的泛化工具占位文案替换为可读中文。
    private static func normalizedTimelineStepLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed {
        case "正在修改 文件":
            return "正在修改代码"
        case "正在阅读 文件":
            return "正在检索代码"
        case "修改 文件":
            return "修改代码"
        case "阅读 文件":
            return "检索代码"
        default:
            return raw
                .replacingOccurrences(of: "正在修改 文件", with: "正在修改代码")
                .replacingOccurrences(of: "正在阅读 文件", with: "正在检索代码")
                .replacingOccurrences(of: "修改 文件", with: "修改代码")
                .replacingOccurrences(of: "阅读 文件", with: "检索代码")
        }
    }

    private static func isGenericToolPlaceholderLabel(_ raw: String) -> Bool {
        let text = singleLinePrompt(raw)
            .replacingOccurrences(of: "…", with: "")
            .replacingOccurrences(of: "...", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let placeholders: Set<String> = [
            "正在修改 文件", "正在阅读 文件",
            "正在修改代码", "正在检索代码",
            "修改 文件", "阅读 文件",
            "修改代码", "检索代码",
        ]
        return placeholders.contains(text)
    }

    /// 泛指的思考占位文案（后端只知道「在思考」、不知道「在想什么」时才会发这些）。
    private static func isGenericThinkingLabel(_ raw: String) -> Bool {
        let text = singleLinePrompt(raw)
            .replacingOccurrences(of: "…", with: "")
            .replacingOccurrences(of: "...", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }
        let generic: Set<String> = [
            "思考中", "思考", "深度思考中", "深度思考", "思考与规划中", "思考与规划",
            "LLM 思考中", "LLM 思考", "LLM 深度思考中", "LLM 深度思考",
            "正在思考", "正在思考中", "正在思考与规划中", "规划中", "分析中", "推理中",
            "thinking", "Planning", "planning", "Reasoning", "reasoning",
        ]
        return generic.contains(text)
    }

    static func filterSourceChanges(_ codeChanges: [FileChangeSummary]?) -> [FileChangeSummary] {
        (codeChanges ?? []).filter { change in
            let lowered = change.path.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !lowered.isEmpty else { return false }
            if lowered.contains("/tmp/") || lowered.hasPrefix("/tmp") || lowered.hasPrefix("/private/tmp") {
                return false
            }
            let ext = lowered.split(separator: ".").last.map(String.init) ?? ""
            return sourceExtensions.contains(ext)
        }
    }

    /// 点击交付条「看 Diff」时优先选中的文件：有静默风险重点复核文件时选第一个，其次选待验证文件，否则选首个非 `/tmp` 源码文件。
    static func preferredDiffTargetPath(
        codeChanges: [FileChangeSummary]?,
        silentRisk: SilentRiskReport?
    ) -> String? {
        let changes = filterSourceChanges(codeChanges)
        guard !changes.isEmpty else { return nil }
        let partitioned = SilentRiskReviewBucketer.partition(changes: changes, report: silentRisk)
        return partitioned.focusFiles.first?.path
            ?? partitioned.unverifiedFiles.first?.path
            ?? changes.first?.path
    }

    /// 判断波次当前是否满足单文件精准回退的前置条件（非空工作区且快照处于可回退状态）。
    static func canRollbackCheckpointFiles(
        checkpoint: WaveCheckpointInfo?,
        workspaceCwd: String
    ) -> Bool {
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, let checkpoint else { return false }
        guard checkpoint.rollbackFileCount > 0 else { return false }
        switch checkpoint.status {
        case .ready, .undone:
            return true
        case .rolledBack, .unavailable:
            return false
        }
    }

    /// 判断交付条上的「看 Diff」按钮当前是否处于激活态（「收起 Diff」）。
    static func isInlineDiffActive(
        selectedDiffPath: String?,
        sourceChanges: [FileChangeSummary],
        isCodeChangesExpanded: Bool,
        workspaceCwd: String
    ) -> Bool {
        guard isCodeChangesExpanded else { return false }
        guard !workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        guard let selectedDiffPath else { return false }
        return sourceChanges.contains(where: { $0.path == selectedDiffPath })
    }

    private var sourceChanges: [FileChangeSummary] {
        Self.filterSourceChanges(wave.codeChanges)
    }

    /// 代码改动是否展开：运行中默认收起，结束后焦点卡或存在实质性静默风险的已结束卡默认展开。
    private var isCodeChangesExpanded: Bool {
        let partitioned = SilentRiskReviewBucketer.partition(changes: sourceChanges, report: wave.silentRisk)
        let hasSubstantiveRisk = wave.silentRisk?.hasSubstantiveRisk == true
            || !partitioned.focusFiles.isEmpty
        return codeChangesOverride ?? ((isFocusCard && !wave.isRunning) || (!wave.isRunning && hasSubstantiveRisk))
    }

    private var isVerifiedDeliveryForChanges: Bool {
        if let receipt = wave.deliveryReceipt, !receipt.isReadOnly {
            return receipt.isVerifiedPass
        }
        return wave.verifyFailCount == 0
            && wave.evidenceLevel != .unverifiedMutation
            && wave.evidenceLevel != .failingLoop
    }

    private var isSubtasksExpanded: Bool {
        subtasksExpandedOverride ?? false
    }

    /// 刘海收起、滑动重开或切换卡片/项目时，重置所有手动展开过的折叠区，恢复「仅展开当前执行步骤」默认态。
    private func resetTransientDisclosureStates() {
        timelineExpanded = false
        codeChangesOverride = nil
        codeChangesShowAll = false
        subtasksExpandedOverride = nil
        planStepsExpanded = false
        isProgressExpanded = false
        selectedDiffPath = nil
        expandedHygieneTraceId = nil
    }

    // MARK: - Body

    var body: some View {
        let changes = sourceChanges
        let steps = allTimelineSteps
        let canDiagnose = wave.hasRealAiNarrative
            || !changes.isEmpty
            || !steps.isEmpty
            || wave.actionCount >= 1
        let narrativeFingerprint = "\(wave.hasRealAiNarrative)|\(wave.summary.count)|\(wave.decisionNote?.count ?? 0)"

        let planSteps = wave.planSteps ?? []
        let isPlanInProgress = planSteps.contains(where: \.isInProgress)
        let isLiveOrActivePlan = wave.isRunning || isPlanInProgress
        let hasSubtasks = (wave.topology?.nodes.count ?? 0) >= 2
            || (wave.mode == .parallelWave && !(wave.isOrchestrated ? wave.childWorkers : wave.workers).isEmpty)
            || !(wave.subagents ?? []).isEmpty
        let sectionWorkspaceCwd = (owningWorkspace?.cwd ?? store.selectedWorkspace?.cwd ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let hasEvidenceSection = !steps.isEmpty
            || !changes.isEmpty
            || hasSubtasks
            || (!isLiveOrActivePlan && !planSteps.isEmpty)

        let headerHeadlineText = Self.resolveHeaderHeadline(
            for: wave,
            bannerTitle: multicaBannerTitle
        )
        let embedsReceiptInHeader = shouldEmbedDeliveryReceiptInHeader(headlineText: headerHeadlineText)
        let settledSummaryInHeader = (!shouldShowInlinePulseMonitor && !embedsReceiptInHeader)
            ? resolvedSettledHeaderSummary
            : nil

        VStack(alignment: .leading, spacing: 10) {
            // Zone 1: 运行态采用三段式弹性动态心电图；已结束态直接融合交付结论或单行摘要（无静态平线）
            headerZone(
                headlineText: headerHeadlineText,
                triggerLine: nil,
                canDiagnose: canDiagnose,
                embedsReceiptInHeader: embedsReceiptInHeader,
                settledSummaryInHeader: settledSummaryInHeader
            )

            if allowsOnboardingBubble,
               isFocusCard,
               let step = store.activeOnboardingStep,
               step == .mascotNarrate || step == .jumpToHost {
                let pointerEdge: CoachmarkPointerEdge = {
                    switch step {
                    case .mascotNarrate:
                        return .topLeading(inset: 28)
                    case .jumpToHost:
                        return .topLeading(inset: 168)
                    case .keyboardShortcuts:
                        return .none
                    }
                }()

                OnboardingCoachmarkBubble(
                    step: step,
                    pointerEdge: pointerEdge,
                    onSkip: {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.dismissOnboardingGuide()
                        }
                    },
                    onNext: {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.advanceOnboardingStep()
                        }
                    }
                )
                .transition(.opacity)
            }

            // Zone 2: 唯一重点结论 / 异常行动带（主操作焦点）
            if !embedsReceiptInHeader {
                deliveryReceiptStrip(embeddedInHeader: false)
            }
            flightPeerConflictStrip
            worktreeSettledActionStrip
            worktreeCreatedQuickAccessStrip
            siblingWorktreeOverlapStrip
            fileConflictIsolationStrip
            stopAttributionStrip
            unifiedRunningAlertPanel
            budgetAlertStrip
            sessionHygieneRolloverStrip
            nativeWaitingUserStrip
            historicalTrapStrip
            finishedPolicyViolationsStrip
            headlessRunningControlStrip
            headlessSettledCommentStrip
            progressNoteBlock
            if isLiveOrActivePlan {
                WavePlanStepsSection(
                    steps: planSteps,
                    isExpanded: $planStepsExpanded
                )
            }
            fallbackFinishedAlertStrip

            // Zone 3: 支撑证据（按运行态 / 已结束态智能排序，单一 0.5pt 分界线 + 左对齐网格）
            if hasEvidenceSection {
                let canRollbackFiles = Self.canRollbackCheckpointFiles(
                    checkpoint: wave.checkpoint,
                    workspaceCwd: sectionWorkspaceCwd
                )
                let useMulticaRework = Self.shouldShowSettledMulticaReworkTrigger(for: wave)

                if isLiveOrActivePlan {
                    VStack(alignment: .leading, spacing: 2) {
                        Rectangle()
                            .fill(Color.white.opacity(0.06))
                            .frame(height: 0.5)
                            .padding(.bottom, 4)

                        WaveTimelineSection(
                            allSteps: steps,
                            isWaveRunning: wave.isRunning,
                            waveStartedAtMs: wave.startedAt,
                            liveStepStartedAtMs: liveStepStartedAt,
                            sourceChanges: changes,
                            isDrawerVisible: store.visualExpanded,
                            defaultCollapsedWhenSettled: true,
                            isExpanded: $timelineExpanded
                        )
                        waveCodeChangesSectionView(
                            changes: changes,
                            sectionWorkspaceCwd: sectionWorkspaceCwd,
                            canRollbackFiles: canRollbackFiles,
                            useMulticaRework: useMulticaRework
                        )
                        waveSubtasksSectionView(conflictingSessionIds: conflictingSessionIds)
                    }
                } else {
                    let hasSecondaryFoldables = !planSteps.isEmpty || !steps.isEmpty || hasSubtasks
                    VStack(alignment: .leading, spacing: 0) {
                        Rectangle()
                            .fill(Color.white.opacity(0.06))
                            .frame(height: 0.5)
                            .padding(.bottom, 6)

                        waveCodeChangesSectionView(
                            changes: changes,
                            sectionWorkspaceCwd: sectionWorkspaceCwd,
                            canRollbackFiles: canRollbackFiles,
                            useMulticaRework: useMulticaRework
                        )

                        if !changes.isEmpty && hasSecondaryFoldables {
                            Rectangle()
                                .fill(Color.white.opacity(0.06))
                                .frame(height: 0.5)
                                .padding(.vertical, 4)
                        }

                        if hasSecondaryFoldables {
                            VStack(alignment: .leading, spacing: 2) {
                                WavePlanStepsSection(
                                    steps: planSteps,
                                    isExpanded: $planStepsExpanded
                                )
                                WaveTimelineSection(
                                    allSteps: steps,
                                    isWaveRunning: wave.isRunning,
                                    waveStartedAtMs: wave.startedAt,
                                    liveStepStartedAtMs: liveStepStartedAt,
                                    sourceChanges: changes,
                                    isDrawerVisible: store.visualExpanded,
                                    defaultCollapsedWhenSettled: true,
                                    isExpanded: $timelineExpanded
                                )
                                waveSubtasksSectionView(conflictingSessionIds: conflictingSessionIds)
                            }
                        }
                    }
                }
            }

            WaveConclusionSection(
                wave: wave,
                promptText: primaryHeadlineText,
                activeDeliveryReceipt: activeDeliveryReceipt,
                suppressDeliveryLine: settledSummaryInHeader != nil
            )

            liveDistillStrip
            immuneReadyHintStrip
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .clipped()
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(wave.isRunning ? Color.white.opacity(0.055) : PulsePalette.cardFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .stroke(cardStrokeColor, lineWidth: 1)
        )
        .onChange(of: narrativeFingerprint) { _, _ in
            if isDiagnosingThisWave {
                diagnosisResetTask?.cancel()
                diagnosisResetTask = nil
                isDiagnosingThisWave = false
            }
        }
        .onChange(of: wave.isRunning) { _, running in
            if running, isDiagnosingThisWave {
                diagnosisResetTask?.cancel()
                diagnosisResetTask = nil
                isDiagnosingThisWave = false
            }
            if running {
                isEditingFollowUpComment = false
                worktreeConfirmMode = nil
            } else {
                isSteeringMenuExpanded = false
                isEditingSoftSteering = false
                isConfirmingHardBrake = false
            }
        }
        .onChange(of: wave.id) { _, _ in
            resetTransientDisclosureStates()
            worktreeConfirmMode = nil
            isSteeringMenuExpanded = false
            isEditingSoftSteering = false
            isConfirmingHardBrake = false
        }
        .onChange(of: store.selectedWorkspaceId) { _, _ in
            resetTransientDisclosureStates()
        }
        .onChange(of: wave.pendingHeadlessSteering?.id) { _, pendingId in
            if pendingId != nil {
                isSteeringMenuExpanded = false
                isEditingSoftSteering = false
                isConfirmingHardBrake = false
            }
        }
        .onChange(of: wave.supportsLiveSteering) { _, supported in
            if !supported {
                isSteeringMenuExpanded = false
                isEditingSoftSteering = false
                isConfirmingHardBrake = false
            }
        }
        .onChange(of: isEditingSoftSteering || isEditingFollowUpComment) { _, editing in
            store.setInlineInputActive(id: "headless-\(wave.id)", active: editing)
        }
        .onChange(of: isEditingSoftSteering) { _, editing in
            if editing {
                Task { @MainActor in
                    focusedInlineField = .softSteering
                }
            } else if focusedInlineField == .softSteering {
                focusedInlineField = nil
            }
        }
        .onChange(of: isEditingFollowUpComment) { _, editing in
            if editing {
                Task { @MainActor in
                    focusedInlineField = .followUpComment
                }
            } else if focusedInlineField == .followUpComment {
                focusedInlineField = nil
            }
        }
        .onChange(of: store.isExpanded) { _, expanded in
            if !expanded {
                resetTransientDisclosureStates()
                isSteeringMenuExpanded = false
                isEditingSoftSteering = false
                isConfirmingHardBrake = false
                isEditingFollowUpComment = false
                worktreeConfirmMode = nil
                focusedInlineField = nil
                store.setInlineInputActive(id: "headless-\(wave.id)", active: false)
            }
        }
        .onChange(of: store.visualExpanded) { _, expanded in
            if !expanded {
                resetTransientDisclosureStates()
            }
        }
        .onDisappear {
            focusedInlineField = nil
            store.setInlineInputActive(id: "headless-\(wave.id)", active: false)
            diagnosisResetTask?.cancel()
            diagnosisResetTask = nil
        }
    }

    private var conflictingSessionIds: Set<String> {
        var ids = Set(wave.fileConflicts?.flatMap(\.sessionIds) ?? [])
        if wave.isRunning, let workspaceFileConflicts {
            ids.formUnion(workspaceFileConflicts.flatMap(\.sessionIds))
        }
        return ids
    }

    private var trimmedHandoffSummary: String? {
        guard !wave.isRunning else { return nil }
        guard let raw = wave.handoffSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var activeDeliveryReceipt: DeliveryReceipt? {
        guard !wave.isRunning, let receipt = wave.deliveryReceipt else { return nil }
        guard !receipt.isReadOnly else { return nil }
        guard !receipt.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return receipt
    }

    private var visiblePolicyViolations: [PolicyViolationItem] {
        guard let violations = wave.policyViolations, !violations.isEmpty else { return [] }
        if wave.isRunning {
            return violations
        }
        guard let receipt = activeDeliveryReceipt else { return violations }
        let receiptNorm = normalizedSummaryCompareKey(receipt.summary)
        // 已结束波次：上方交付质检条已经写明的契约/违约项绝不再重复画第二条框；
        // 仅保留带精确代码行号的 code/path 红线或尚未覆盖到的补充违约。
        return violations.filter { item in
            if item.kind == "code" || item.kind == "path" {
                return true
            }
            let reasonNorm = normalizedSummaryCompareKey(item.reason)
            if !reasonNorm.isEmpty && receiptNorm.contains(reasonNorm) {
                return false
            }
            return !isDuplicateText(item.reason, of: receipt.summary)
        }
    }

    private func normalizedSummaryCompareKey(_ text: String) -> String {
        text
            .lowercased()
            .replacingOccurrences(of: "：", with: ":")
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined()
    }

    /// 卡片外框始终保持克制中性细线：色彩能量集中留给状态文字与唯一行动带，不再给整卡套一圈浑黄/大红框。
    private var cardStrokeColor: Color {
        if wave.isRunning {
            return Color.white.opacity(0.14)
        }
        return PulsePalette.hairline
    }

    private func waveCodeChangesSectionView(
        changes: [FileChangeSummary],
        sectionWorkspaceCwd: String,
        canRollbackFiles: Bool,
        useMulticaRework: Bool
    ) -> some View {
        WaveCodeChangesSection(
            sourceChanges: changes,
            isFocusCard: isFocusCard,
            isWaveRunning: wave.isRunning,
            overrideExpanded: $codeChangesOverride,
            showAll: $codeChangesShowAll,
            workspaceCwd: sectionWorkspaceCwd,
            selectedDiffPath: $selectedDiffPath,
            preferredAgentType: headerAgentType,
            silentRisk: wave.silentRisk,
            isVerifiedDelivery: isVerifiedDeliveryForChanges,
            isSandboxBlocked: wave.deliveryReceipt?.isSandboxBlocked == true,
            canRollbackFiles: canRollbackFiles,
            isCheckpointBusy: store.checkpointBusyWaveIds.contains(wave.id),
            onRollbackFile: canRollbackFiles ? { filePath in
                store.rollbackWaveCheckpoint(
                    cwd: sectionWorkspaceCwd,
                    waveId: wave.id,
                    checkpointId: wave.checkpoint?.checkpointId,
                    filePaths: [filePath],
                    reason: Self.rollbackReason(for: wave)
                )
            } : nil,
            onOpenFileAtLine: { url, line in
                if let appName = FileEditorLauncher.openFile(
                    url,
                    preferredAgentType: headerAgentType,
                    line: line
                ) {
                    let label = (line ?? 0) > 0 ? "\(url.lastPathComponent):L\(line!)" : url.lastPathComponent
                    store.showToast("已在 \(appName) 打开 \(label)")
                }
            },
            onFileOpened: { fileName, appName in
                store.showToast("已在 \(appName) 打开 \(fileName)")
            },
            onRequestRiskFix: { fileFindings in
                guard let prompt = SilentRiskFixPromptBuilder.build(
                    findings: fileFindings,
                    waveTitle: wave.title
                ) else { return }
                if useMulticaRework {
                    openFollowUpComment(prefill: prompt)
                } else {
                    store.copyToClipboard(prompt, toast: "代码隐患修复指令已复制 ✓")
                    Self.recordCopySteering(
                        for: wave,
                        in: store,
                        workspaceCwd: sectionWorkspaceCwd,
                        workspaceProjectName: owningWorkspace?.projectName,
                        prompt: prompt
                    )
                }
            },
            riskFixButtonLabel: useMulticaRework ? "发评论修隐患" : "复制修复指令",
            onOpenFileDiff: { path in
                openWaveDiffWindow(
                    initialSelectedPath: path,
                    changes: changes,
                    workspaceCwd: sectionWorkspaceCwd
                )
            }
        )
    }

    private var hasVisibleCheckpointAction: Bool {
        guard let checkpoint = wave.checkpoint else { return false }
        switch checkpoint.status {
        case .ready, .undone:
            return checkpoint.rollbackFileCount > 0
        case .rolledBack:
            if checkpoint.canUndoRollback { return true }
            let summary = checkpoint.lastActionSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return !summary.isEmpty
        case .unavailable:
            return false
        }
    }

    private var hasSettledDeliveryReceipt: Bool {
        !wave.isRunning && (activeDeliveryReceipt != nil || trimmedHandoffSummary != nil || hasVisibleCheckpointAction)
    }

    private func shouldEmbedDeliveryReceiptInHeader(headlineText: String?) -> Bool {
        !shouldShowInlinePulseMonitor
            && hasSettledDeliveryReceipt
            && headlineText == nil
            && !hasVisibleMulticaHeaderBadges
    }

    private var resolvedSettledHeaderSummary: String? {
        guard !wave.isRunning, !Self.shouldShowStatusTextLabel(for: statusKind) else { return nil }
        guard let summary = readableWaveText(wave.summary) else { return nil }
        let prompt = primaryHeadlineText ?? ""
        guard !isDuplicateText(summary, of: prompt) else { return nil }
        let hasSubtasks = (wave.topology?.nodes.count ?? 0) >= 2
            || wave.mode == .parallelWave
            || !(wave.subagents ?? []).isEmpty
        if hasSubtasks && (summary.contains("子任务并行") || summary.contains("子任务已完成")) {
            return nil
        }
        return summary
    }

    @ViewBuilder
    private func waveSubtasksSectionView(conflictingSessionIds: Set<String>) -> some View {
        WaveSubtasksSection(
            wave: wave,
            conflictingSessionIds: conflictingSessionIds,
            overrideExpanded: $subtasksExpandedOverride,
            onCopyRemediation: { prompt in
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(prompt, forType: .string)
            },
            traceDetailLookup: { traceId in
                store.immuneTraceDetails[traceId]
            },
            traceLoadingLookup: { traceId in
                store.loadingImmuneTraceIds.contains(traceId)
            },
            traceFeedbackLookup: { traceId in
                store.immuneTraceFeedbackById[traceId]
            },
            onFetchTraceDetail: { traceId in
                if store.immuneTraceDetails[traceId] == nil {
                    store.fetchImmuneTraceDetail(traceId: traceId)
                }
            },
            onSubmitTraceFeedback: { traceId, feedback in
                store.submitImmuneTraceFeedback(traceId: traceId, feedback: feedback)
            }
        )
    }

    @ViewBuilder
    private func deliveryReceiptStrip(embeddedInHeader: Bool) -> some View {
        if hasSettledDeliveryReceipt {
            let changes = sourceChanges
            let totalAdded = changes.reduce(0) { $0 + max(0, $1.addedLines) }
            let totalRemoved = changes.reduce(0) { $0 + max(0, $1.removedLines) }
            let lineDelta: (added: Int, removed: Int)? = (totalAdded > 0 || totalRemoved > 0)
                ? (totalAdded, totalRemoved)
                : nil

            let hasHighSilentRisk = wave.silentRisk?.hasHighRisk == true
            let hasSubstantiveSilentRisk = wave.silentRisk?.hasSubstantiveRisk == true
            let isCleanPass = activeDeliveryReceipt?.isVerifiedPass == true
                && activeDeliveryReceipt?.hasUncoveredStacks != true
                && !hasHighSilentRisk
                && !hasSubstantiveSilentRisk
            let useMulticaRework = Self.shouldShowSettledMulticaReworkTrigger(for: wave)
            let riskFixPrompt: String? = hasSubstantiveSilentRisk
                ? SilentRiskFixPromptBuilder.build(
                    findings: wave.silentRisk?.findings ?? [],
                    waveTitle: wave.title
                )
                : nil
            let hasMutationsOrNeedsHandoff = !changes.isEmpty
                || (activeDeliveryReceipt?.mutatedSourceFiles ?? 0) > 0
                || activeDeliveryReceipt?.isUnverifiedMutation == true
                || activeDeliveryReceipt?.isFailingExit == true
                || activeDeliveryReceipt?.hasUncoveredStacks == true
                || trimmedHandoffSummary != nil
            let handoffMarker: String? = isShowingSessionHygieneRolloverStrip
                ? nil
                : (hasMutationsOrNeedsHandoff
                    ? (trimmedHandoffSummary ?? "ready")
                    : trimmedHandoffSummary)

            let acknowledgeAction: (() -> Void)? = (isFocusCard && isCleanPass)
                ? { store.acknowledgeCompletedWave() }
                : nil

            let workspaceCwd = (owningWorkspace?.cwd ?? store.selectedWorkspace?.cwd ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let canTriggerCheckpoint = !workspaceCwd.isEmpty
            let cachedFlightTimeline: FlightTimelineSnapshot? = {
                guard !workspaceCwd.isEmpty else { return nil }
                let waveKey = PulseStore.flightTimelineCacheKey(cwd: workspaceCwd, waveId: wave.id)
                if let exact = store.flightTimelinesByKey[waveKey] {
                    return exact
                }
                let cwdKey = PulseStore.flightTimelineCacheKey(cwd: workspaceCwd, waveId: nil)
                if let fallback = store.flightTimelinesByKey[cwdKey],
                   fallback.waveId == nil || fallback.waveId == wave.id {
                    return fallback
                }
                return nil
            }()
            let diffTargetPath = Self.preferredDiffTargetPath(
                codeChanges: wave.codeChanges,
                silentRisk: wave.silentRisk
            )
            let canToggleDiff = !workspaceCwd.isEmpty && diffTargetPath != nil

            DeliveryReceiptStrip(
                receipt: activeDeliveryReceipt,
                handoffSummary: handoffMarker,
                lineDelta: lineDelta,
                changedFileCount: changes.count,
                isDiffActive: false,
                onToggleDiff: canToggleDiff ? {
                    openWaveDiffWindow(
                        initialSelectedPath: diffTargetPath,
                        changes: changes,
                        workspaceCwd: workspaceCwd
                    )
                } : nil,
                onCopyFollowUp: { prompt in
                    store.copyToClipboard(prompt, toast: "追问指令已复制 ✓")
                },
                onCopyHandoff: { _ in
                    let handoff = CrossAgentHandoffBuilder.build(
                        wave: wave,
                        workspace: owningWorkspace,
                        sessions: store.sessions
                    )
                    store.copyToClipboard(handoff, toast: "接力摘要已复制 ✓")
                },
                onAcknowledge: acknowledgeAction,
                hasSilentRisk: wave.silentRisk?.hasFindings == true,
                hasHighSilentRisk: hasHighSilentRisk,
                hasSubstantiveSilentRisk: hasSubstantiveSilentRisk,
                riskFixLabel: riskFixPrompt != nil ? (useMulticaRework ? "发评论修隐患" : "复制修复指令") : nil,
                onRiskFix: riskFixPrompt.map { prompt in
                    {
                        if useMulticaRework {
                            openFollowUpComment(prefill: prompt)
                        } else {
                            store.copyToClipboard(prompt, toast: "代码隐患修复指令已复制 ✓")
                            Self.recordCopySteering(
                                for: wave,
                                in: store,
                                workspaceCwd: workspaceCwd,
                                workspaceProjectName: owningWorkspace?.projectName,
                                prompt: prompt
                            )
                        }
                    }
                },
                checkpoint: wave.checkpoint,
                isCheckpointBusy: store.checkpointBusyWaveIds.contains(wave.id),
                onRollbackCheckpoint: canTriggerCheckpoint ? {
                    store.rollbackWaveCheckpoint(
                        cwd: workspaceCwd,
                        waveId: wave.id,
                        checkpointId: wave.checkpoint?.checkpointId,
                        filePaths: nil,
                        reason: Self.rollbackReason(for: wave)
                    )
                } : nil,
                onUndoRollback: canTriggerCheckpoint ? {
                    store.undoWaveRollback(
                        cwd: workspaceCwd,
                        waveId: wave.id,
                        checkpointId: wave.checkpoint?.checkpointId
                    )
                } : nil,
                flightAnchors: cachedFlightTimeline?.anchors ?? [],
                onOpenRollbackOptions: canTriggerCheckpoint ? {
                    store.fetchFlightTimeline(
                        cwd: workspaceCwd,
                        waveId: wave.id,
                        sessionId: wave.primarySessionId.isEmpty ? nil : wave.primarySessionId,
                        limit: 12
                    )
                } : nil,
                onRollbackToAnchor: canTriggerCheckpoint ? { anchor, copyHandoff in
                    let projectName = (owningWorkspace?.projectName ?? store.selectedWorkspace?.projectName ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    let reason = Self.rollbackReason(for: wave)
                    store.rollbackToFlightAnchor(
                        cwd: workspaceCwd,
                        checkpointId: anchor.checkpointId,
                        waveId: wave.id,
                        filePaths: nil,
                        reason: reason
                    ) { result in
                        guard result.ok, copyHandoff else { return }
                        let handoff = CrossAgentHandoffBuilder.buildPostRollbackCleanRestartHandoff(
                            projectName: projectName,
                            cwd: workspaceCwd,
                            anchor: anchor,
                            restoredFiles: result.restoredFiles,
                            removedNewFiles: result.removedNewFiles,
                            reason: reason
                        )
                        store.copyToClipboard(handoff, toast: "已撤回并复制交接说明 ✓")
                    }
                } : nil,
                embeddedInHeader: embeddedInHeader,
                headerDurationText: embeddedInHeader ? wave.durationSeconds.map(compactDurationText) : nil,
                headerTrailingView: embeddedInHeader ? AnyView(trailingHeaderActionControls) : nil
            )
        }
    }

    private func openWaveDiffWindow(
        initialSelectedPath: String?,
        changes: [FileChangeSummary],
        workspaceCwd: String
    ) {
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return }

        let project = (owningWorkspace?.projectName ?? store.selectedWorkspace?.projectName ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let headline = (primaryHeadlineText ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTitle: String = {
            let validProject = !project.isEmpty && project.lowercased() != "workdir" ? project : ""
            if !validProject.isEmpty && !headline.isEmpty {
                return headline.localizedCaseInsensitiveContains(validProject)
                    ? headline
                    : "\(validProject) · \(headline)"
            }
            if !headline.isEmpty { return headline }
            if !validProject.isEmpty { return validProject }
            return "本轮代码改动"
        }()

        ApprovalDiffReviewWindowController.shared.showWaveDiff(
            title: resolvedTitle,
            agentType: headerAgentType,
            workspaceCwd: trimmedCwd,
            changes: changes,
            silentRisk: wave.silentRisk,
            initialSelectedPath: initialSelectedPath,
            waveStartedAt: wave.startedAt,
            store: store,
            onCopyHandoff: {
                let handoff = CrossAgentHandoffBuilder.build(
                    wave: wave,
                    workspace: owningWorkspace,
                    sessions: store.sessions
                )
                store.copyToClipboard(handoff, toast: "接力摘要已复制 ✓")
            }
        )
    }

    static func shouldShowStopAttributionRetryAction(
        _ attr: StopAttribution,
        isAntigravityWave: Bool
    ) -> Bool {
        attr.retryable == true && !attr.isCompletedBeforeStop && isAntigravityWave
    }

    static func stopAttributionCopyToast(for attr: StopAttribution) -> String {
        attr.isCompletedBeforeStop ? "核对指令已复制 ✓" : "续跑指令已复制 ✓"
    }

    @ViewBuilder
    private var stopAttributionStrip: some View {
        if !wave.isRunning,
           let attr = wave.stopAttribution,
           attr.isLlmFault {
            let reason = attr.reason.trimmingCharacters(in: .whitespacesAndNewlines)
            if !reason.isEmpty {
                let trimmedPrompt = attr.resumePrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
                let prompt = (trimmedPrompt?.isEmpty == false) ? trimmedPrompt : nil
                let useMulticaRework = Self.shouldShowSettledMulticaReworkTrigger(for: wave)
                let showRetryAction = !useMulticaRework && Self.shouldShowStopAttributionRetryAction(
                    attr,
                    isAntigravityWave: isAntigravityWave
                )
                CompactAlertStrip(
                    reason: reason,
                    isCritical: attr.isRed && !attr.isCompletedBeforeStop,
                    steeringPrompt: useMulticaRework ? nil : prompt,
                    onCopy: { prompt in
                        store.copyToClipboard(prompt, toast: Self.stopAttributionCopyToast(for: attr))
                    },
                    actionLabel: useMulticaRework ? "发评论返工" : (showRetryAction ? "去窗口重试" : nil),
                    actionIcon: useMulticaRework ? "arrow.uturn.forward" : "arrow.up.forward.app",
                    actionHelp: useMulticaRework ? "展开评论框，发送后将公开发表到 Multica Issue 并唤醒 AI 重跑" : nil,
                    onAction: useMulticaRework
                        ? { openFollowUpComment(prefill: prompt ?? reason) }
                        : (showRetryAction
                            ? { store.activateWavePanel(wave, workspace: store.selectedWorkspace ?? owningWorkspace) }
                            : nil)
                )
            }
        }
    }

    private var isAntigravityWave: Bool {
        if let orch = wave.orchestratorAgentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           orch == "antigravity" {
            return true
        }
        if wave.agentTypes.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" }) {
            return true
        }
        if wave.workers.contains(where: { $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" }) {
            return true
        }
        return false
    }

    @ViewBuilder
    private var unifiedRunningAlertPanel: some View {
        let items = unifiedRunningAlertEntries
        if !items.isEmpty {
            let useMulticaRework = Self.shouldShowSettledMulticaReworkTrigger(for: wave)
            UnifiedAlertPanel(
                entries: items,
                onCopyPrompt: { prompt in
                    if useMulticaRework {
                        openFollowUpComment(prefill: prompt)
                    } else {
                        let toast = items.count > 1 ? "已复制全部 \(items.count) 条纠偏指令 ✓" : "纠偏指令已复制 ✓"
                        store.copyToClipboard(prompt, toast: toast)
                        Self.recordCopySteering(
                            for: wave,
                            in: store,
                            workspaceCwd: owningWorkspace?.cwd,
                            workspaceProjectName: owningWorkspace?.projectName,
                            prompt: prompt
                        )
                    }
                },
                actionLabelOverride: useMulticaRework ? "发评论返工" : nil,
                actionIconOverride: useMulticaRework ? "arrow.uturn.forward" : nil,
                actionHelpOverride: useMulticaRework ? "展开评论框，发送后将公开发表到 Multica Issue 并唤醒 AI 重跑" : nil
            )
        }
    }

    @ViewBuilder
    private var budgetAlertStrip: some View {
        if wave.isRunning,
           wave.sessionHygiene?.isRolloverRecommended != true,
           let telemetry = wave.liveTelemetry,
           let alert = telemetry.budgetAlert {
            let rawReason = alert.reason.trimmingCharacters(in: .whitespacesAndNewlines)
            let reason: String = {
                if let latest = telemetry.latestContextTokens,
                   latest > 0,
                   let window = telemetry.contextWindowTokens,
                   window > 0,
                   let ratio = telemetry.contextFillRatio,
                   ratio.isFinite {
                    let pct = Int(round(ratio * 100))
                    let usedLabel = WaveTelemetryFormatter.compactTokenLabel(latest)
                    let windowLabel = WaveTelemetryFormatter.compactTokenLabel(window)
                    let prefix = wave.isOrchestrated ? "主会话上下文估算" : "上下文估算"
                    return "\(prefix) \(pct)%（\(usedLabel)/\(windowLabel)）"
                }
                return rawReason
            }()
            let suggestion = alert.suggestion.trimmingCharacters(in: .whitespacesAndNewlines)
            let tooltipText: String = {
                var lines: [String] = []
                if !reason.isEmpty {
                    let modelSuffix = telemetry.model
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .flatMap { $0.isEmpty ? nil : " · \($0)" } ?? ""
                    lines.append("\(reason)\(modelSuffix)")
                }
                lines.append("口径：最近一次请求输入 + 缓存读取 token ÷ 估算窗口上限（不含独立子任务的临时上下文；与宿主自身 UI 统计口径可能略有差异）")
                if !suggestion.isEmpty {
                    lines.append(suggestion)
                }
                return lines.joined(separator: "\n")
            }()
            if !reason.isEmpty || !suggestion.isEmpty {
                let hasUrgentRedPanel = unifiedRunningAlertEntries.contains(where: \.isRed)
                let tint = alert.isRed ? PulsePalette.coral : PulsePalette.warn
                let fillOpacity: Double = hasUrgentRedPanel
                    ? 0.05
                    : (alert.isRed ? 0.11 : 0.09)
                let strokeOpacity: Double = hasUrgentRedPanel
                    ? 0.14
                    : (alert.isRed ? 0.22 : 0.18)

                HStack(alignment: .center, spacing: 6) {
                    Circle()
                        .fill(tint)
                        .frame(width: 6, height: 6)

                    HStack(alignment: .center, spacing: 4) {
                        if !reason.isEmpty {
                            Text(reason)
                                .font(NotchTypography.rowSecondary)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .layoutPriority(1)
                        }

                        if !suggestion.isEmpty {
                            Text(reason.isEmpty ? suggestion : "· \(suggestion)")
                                .font(NotchTypography.rowSecondaryRegular)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    .help(tooltipText)

                    Spacer(minLength: 4)

                    Button {
                        let handoff = CrossAgentHandoffBuilder.buildStopLossHandoff(
                            wave: wave,
                            workspaceName: owningWorkspace?.projectName,
                            workspaceCwd: owningWorkspace?.cwd,
                            sessions: store.sessions
                        )
                        store.copyToClipboard(handoff, toast: "接力摘要已复制 ✓（可直接贴入新会话）")
                    } label: {
                        HStack(alignment: .center, spacing: 3) {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 9, weight: .semibold))
                            Text("复制接力摘要")
                                .font(NotchTypography.microBadge)
                                .lineLimit(1)
                        }
                        .foregroundStyle(tint)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(tint.opacity(alert.isRed ? 0.16 : 0.12))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("仅复制接力摘要到剪贴板供新会话粘贴，不会关闭当前窗口")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, minHeight: 28, maxHeight: 36, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(tint.opacity(fillOpacity))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(tint.opacity(strokeOpacity), lineWidth: 1)
                )
            }
        }
    }

    static func shouldShowSessionHygieneRolloverStrip(
        wave: WorkWave,
        isFocusCard: Bool,
        coldCacheAlertEnabled: Bool,
        isSnoozed: Bool
    ) -> Bool {
        guard !wave.isRunning, isFocusCard, let hygiene = wave.sessionHygiene, !isSnoozed else {
            return false
        }
        let hasColdCacheReason = hygiene.reasons.contains(where: { $0.code == "idle_cache_cold" })
        return hygiene.isRolloverRecommended || (coldCacheAlertEnabled && hasColdCacheReason)
    }

    private var isShowingSessionHygieneRolloverStrip: Bool {
        guard let hygiene = wave.sessionHygiene else { return false }
        let isSnoozed = store.isSessionHygieneSnoozed(
            sessionId: hygiene.sessionId,
            currentTurnCount: hygiene.turnCount
        )
        return Self.shouldShowSessionHygieneRolloverStrip(
            wave: wave,
            isFocusCard: isFocusCard,
            coldCacheAlertEnabled: store.coldCacheAlertEnabled,
            isSnoozed: isSnoozed
        )
    }

    /// 换窗水位线（`rollover_recommended`）直接升格为手办正右侧的稳态对话气泡强提示（零闪烁），
    /// 而被动闲置冷缓存提示（`idle_cache_cold`）保持克制留在下方 Zone 2。
    private var isShowingSessionHygieneRolloverCallout: Bool {
        guard isShowingSessionHygieneRolloverStrip,
              let hygiene = wave.sessionHygiene else {
            return false
        }
        return hygiene.isRolloverRecommended
    }

    /// 换窗/减负卡片：紧贴头部下方 100% 通栏展开，与手办左缘、报错条及下方 `WaveDisclosureCard`
    /// 共用同一瑞士左对齐网格（避免手办下方出现空洞），深曜石中性底 + 细描边 + 三档语义微标，零闪烁。
    @ViewBuilder
    private var sessionHygieneMascotCallout: some View {
        if isShowingSessionHygieneRolloverCallout,
           let hygiene = wave.sessionHygiene {
            let copy = SessionHygieneRolloverCopy.resolve(for: hygiene)
            let inspectPath = hygiene.inspectPath?.trimmingCharacters(in: .whitespacesAndNewlines)
            let trashablePaths = trashableTempPaths(for: hygiene)
            let trimmedTraceId = hygiene.traceId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let traceId = (trimmedTraceId?.isEmpty == false) ? trimmedTraceId : nil

            let accentColor: Color = {
                switch copy.tier {
                case .compactRecoverable: return PulsePalette.sky
                case .rolloverRecommended: return PulsePalette.warn
                case .urgentRollover: return PulsePalette.coral
                }
            }()
            let surfaceFill: Color = copy.tier == .urgentRollover
                ? PulsePalette.coral.opacity(0.07)
                : Color.white.opacity(0.058)
            let surfaceStroke: Color = {
                switch copy.tier {
                case .compactRecoverable: return Color.white.opacity(0.14)
                case .rolloverRecommended: return PulsePalette.warn.opacity(0.28)
                case .urgentRollover: return PulsePalette.coral.opacity(0.36)
                }
            }()
            let primaryFill: Color = copy.isCompactRecoverable
                ? Color.white.opacity(0.13)
                : Color.white.opacity(0.90)
            let primaryHoverFill: Color = copy.isCompactRecoverable
                ? Color.white.opacity(0.20)
                : Color.white
            let primaryForeground: Color = copy.isCompactRecoverable
                ? PulsePalette.primaryText
                : PulsePalette.darkButtonLabel
            let primaryIcon = copy.isCompactRecoverable
                ? "text.badge.minus"
                : "plus.square.on.square"

            VStack(alignment: .leading, spacing: 7) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(copy.badgeTitle)
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(accentColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(accentColor.opacity(0.14))
                            )
                            .fixedSize()

                        Text(copy.cardTitle)
                            .font(NotchTypography.rowPrimaryStrong)
                            .lineSpacing(2)
                            .foregroundStyle(PulsePalette.primaryText)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Text(copy.metricsLine)
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(sessionHygieneTooltip(hygiene))

                HStack(alignment: .center, spacing: 6) {
                    HygieneMicroActionButton(
                        icon: primaryIcon,
                        title: copy.primaryActionTitle,
                        foreground: primaryForeground,
                        fill: primaryFill,
                        hoverFill: primaryHoverFill,
                        helpText: copy.isCompactRecoverable
                            ? "复制 /compact 到剪贴板，贴入当前对话即可清理历史图片提速"
                            : "复制净身交接摘要到剪贴板，请直接新建对话窗口粘贴继续（不会关闭当前窗口）"
                    ) {
                        if copy.isCompactRecoverable {
                            store.copyToClipboard("/compact", toast: copy.copiedToast)
                        } else {
                            let handoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
                                wave: wave,
                                workspace: owningWorkspace,
                                hygiene: hygiene,
                                sessions: store.sessions
                            )
                            store.copyToClipboard(handoff, toast: copy.handoffCopiedToast)
                        }
                    }

                    if let secondaryTitle = copy.secondaryHandoffTitle {
                        HygieneMicroActionButton(
                            icon: "plus.square.on.square",
                            title: secondaryTitle,
                            foreground: PulsePalette.bodyText,
                            fill: Color.white.opacity(0.06),
                            hoverFill: Color.white.opacity(0.12),
                            helpText: "如果本段任务已收口，也可直接复制交接摘要开一个全新对话窗口"
                        ) {
                            let handoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
                                wave: wave,
                                workspace: owningWorkspace,
                                hygiene: hygiene,
                                sessions: store.sessions
                            )
                            store.copyToClipboard(handoff, toast: copy.handoffCopiedToast)
                        }
                    }

                    if let inspectPath, !inspectPath.isEmpty {
                        HygieneMicroIconButton(
                            systemName: "folder",
                            size: 22,
                            tint: PulsePalette.secondaryText,
                            helpText: "在 Finder 中查看当前会话磁盘占用目录"
                        ) {
                            store.revealSessionFootprintInFinder(path: inspectPath)
                        }
                    }

                    if !trashablePaths.isEmpty {
                        sessionTempTrashButton(for: hygiene, paths: trashablePaths, compact: false)
                    }

                    Spacer(minLength: 4)

                    if let traceId {
                        Button {
                            let willExpand = expandedHygieneTraceId != traceId
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                expandedHygieneTraceId = willExpand ? traceId : nil
                            }
                            if willExpand, store.immuneTraceDetails[traceId] == nil {
                                store.fetchImmuneTraceDetail(traceId: traceId)
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: expandedHygieneTraceId == traceId ? "chevron.up" : "doc.text.magnifyingglass")
                                    .font(.system(size: 9, weight: .medium))
                                Text("依据")
                                    .font(NotchTypography.rowSecondary)
                            }
                            .foregroundStyle(expandedHygieneTraceId == traceId ? PulsePalette.secondaryText : PulsePalette.metaText)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("查看本次触发的判定依据与实测指标，支持标为误报")
                    }

                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.snoozeSessionHygiene(
                                sessionId: hygiene.sessionId,
                                currentTurnCount: hygiene.turnCount,
                                turns: 1
                            )
                        }
                    } label: {
                        Text("本轮忽略")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.metaText)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("仅忽略当前这一轮提醒（若继续在本窗口对话，下轮结束后仍会提示）")
                }

                if let traceId, expandedHygieneTraceId == traceId {
                    sessionHygieneTraceEvidenceDrawer(traceId: traceId, hygiene: hygiene)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(surfaceFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(surfaceStroke, lineWidth: 0.5)
            )
        }
    }

    @ViewBuilder
    private func sessionHygieneTraceEvidenceDrawer(
        traceId: String,
        hygiene: SessionHygieneReport
    ) -> some View {
        let detail = store.immuneTraceDetails[traceId]
        let isLoading = store.loadingImmuneTraceIds.contains(traceId)
        let currentFeedback = store.immuneTraceFeedbackById[traceId]
            ?? detail?.userFeedback
            ?? "none"
        let isMarkedFalsePositive = currentFeedback == "false_positive"

        VStack(alignment: .leading, spacing: 6) {
            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 0.5)

            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    if let detail {
                        let summaryText = detail.evidence.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                        let ruleIdText = detail.ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !ruleIdText.isEmpty || !summaryText.isEmpty {
                            HStack(alignment: .firstTextBaseline, spacing: 5) {
                                if !ruleIdText.isEmpty {
                                    Text(ruleIdText)
                                        .font(NotchTypography.microBadgeMono)
                                        .foregroundStyle(PulsePalette.secondaryText)
                                        .fixedSize()
                                }
                                if !summaryText.isEmpty {
                                    Text(summaryText)
                                        .font(NotchTypography.rowSecondaryRegular)
                                        .lineSpacing(2)
                                        .foregroundStyle(PulsePalette.secondaryText)
                                        .lineLimit(2)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }

                        let pairs = Self.compactHygieneMetricPairs(for: detail.evidence)
                        if !pairs.isEmpty {
                            Text(pairs.joined(separator: " · "))
                                .font(NotchTypography.microBadgeMono)
                                .monospacedDigit()
                                .lineSpacing(2)
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    } else if isLoading {
                        Text("正在读取判定依据…")
                            .font(NotchTypography.rowSecondaryRegular)
                            .foregroundStyle(PulsePalette.metaText)
                    } else if !hygiene.reasons.isEmpty {
                        ForEach(Array(hygiene.reasons.prefix(2).enumerated()), id: \.offset) { _, reason in
                            let label = reason.label.trimmingCharacters(in: .whitespacesAndNewlines)
                            let detailText = reason.detail.trimmingCharacters(in: .whitespacesAndNewlines)
                            let line = [label, detailText].filter { !$0.isEmpty }.joined(separator: "：")
                            if !line.isEmpty {
                                Text(line)
                                    .font(NotchTypography.rowSecondaryRegular)
                                    .lineSpacing(2)
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .lineLimit(2)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    } else if !hygiene.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(hygiene.summary)
                            .font(NotchTypography.rowSecondaryRegular)
                            .lineSpacing(2)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    store.submitImmuneTraceFeedback(traceId: traceId, feedback: "false_positive")
                } label: {
                    Text(isMarkedFalsePositive ? "已标误报 ✓" : "标为误报")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(isMarkedFalsePositive ? PulsePalette.mutedSage : PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isMarkedFalsePositive ? PulsePalette.mutedSage.opacity(0.12) : Color.white.opacity(0.06))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(isMarkedFalsePositive)
                .help(isMarkedFalsePositive ? "已标记为误报，将用于调优后续触发阈值" : "认为本次提示不准确时，标为误报以调优规则")
            }
        }
    }

    private static func compactHygieneMetricPairs(for evidence: ImmuneTraceEvidenceDTO) -> [String] {
        let metrics = evidence.metrics ?? [:]
        let thresholds = evidence.thresholds ?? [:]
        let thresholdKeyMap: [String: String] = [
            "contextFillRatio": "rolloverContextFillRatio",
            "postCompactionFloorRatio": "rolloverPostCompactionFloorRatio",
            "latencyDegradationRatio": "rolloverLatencyRatio",
            "recentMedianLatencyMs": "rolloverLatencyMinRecentMs",
            "compactionCount": "rolloverCompactionCountWithFloor",
        ]

        func matchedThreshold(for metricKey: String) -> ImmuneMetricValue? {
            if let direct = thresholds[metricKey] {
                return direct
            }
            if let mappedKey = thresholdKeyMap[metricKey], let mapped = thresholds[mappedKey] {
                return mapped
            }
            return nil
        }

        if !metrics.isEmpty {
            let orderedKeys = metrics.keys.sorted { lhs, rhs in
                let lhsHasTh = matchedThreshold(for: lhs) != nil
                let rhsHasTh = matchedThreshold(for: rhs) != nil
                if lhsHasTh != rhsHasTh {
                    return lhsHasTh && !rhsHasTh
                }
                return lhs < rhs
            }
            return orderedKeys.prefix(4).compactMap { key in
                guard let value = metrics[key] else { return nil }
                if let threshold = matchedThreshold(for: key) {
                    return "\(key)=\(value.displayString)/\(threshold.displayString)"
                }
                return "\(key)=\(value.displayString)"
            }
        }

        return thresholds.keys.sorted().prefix(4).compactMap { key in
            guard let threshold = thresholds[key] else { return nil }
            return "\(key)=\(threshold.displayString)"
        }
    }

    @ViewBuilder
    private var sessionHygieneRolloverStrip: some View {
        if isShowingSessionHygieneRolloverStrip,
           !isShowingSessionHygieneRolloverCallout,
           let hygiene = wave.sessionHygiene {
            let hasColdCacheReason = hygiene.reasons.contains(where: { $0.code == "idle_cache_cold" })
            let isProactiveIdleHint = hasColdCacheReason && !hygiene.isRolloverRecommended
            let indicatorTint: Color = isProactiveIdleHint ? PulsePalette.sky.opacity(0.85) : PulsePalette.warn
            let headlineText = hygiene.headline.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedHeadline = headlineText.isEmpty
                ? (hasColdCacheReason ? "对话已闲置，开新窗更快" : "建议切换新会话")
                : headlineText
            let summaryText = hygiene.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            let inspectPath = hygiene.inspectPath?.trimmingCharacters(in: .whitespacesAndNewlines)
            let trashablePaths = trashableTempPaths(for: hygiene)
            let copyButtonTitle = hasColdCacheReason ? "开新窗摘要" : "复制接力"
            let copyToast = hasColdCacheReason
                ? "摘要已复制，可直接开新对话粘贴 ✓"
                : "接力摘要已复制（可直接贴入新会话）"

            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(indicatorTint)
                    .frame(width: 5, height: 5)

                Group {
                    if !hygiene.isRolloverRecommended && hasColdCacheReason {
                        Text(!summaryText.isEmpty ? summaryText : resolvedHeadline)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else if !summaryText.isEmpty && summaryText != resolvedHeadline {
                        HStack(alignment: .center, spacing: 4) {
                            Text(resolvedHeadline)
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.primaryText.opacity(0.9))
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .layoutPriority(1)
                            Text("· \(summaryText)")
                                .font(NotchTypography.rowSecondaryRegular)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    } else {
                        Text(resolvedHeadline)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.primaryText.opacity(0.9))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .help(sessionHygieneTooltip(hygiene))

                Spacer(minLength: 6)

                HygieneMicroActionButton(
                    icon: "doc.on.doc",
                    title: copyButtonTitle,
                    foreground: isProactiveIdleHint ? PulsePalette.primaryText : PulsePalette.warn,
                    fill: isProactiveIdleHint ? Color.white.opacity(0.08) : PulsePalette.warn.opacity(0.14),
                    hoverFill: isProactiveIdleHint ? Color.white.opacity(0.14) : PulsePalette.warn.opacity(0.22),
                    helpText: "仅复制摘要到剪贴板供新会话粘贴，不会关闭当前窗口"
                ) {
                    let handoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
                        wave: wave,
                        workspace: owningWorkspace,
                        hygiene: hygiene,
                        sessions: store.sessions
                    )
                    store.copyToClipboard(handoff, toast: copyToast)
                    if hasColdCacheReason {
                        store.recordColdCacheHandoff(wave: wave, hygiene: hygiene)
                    }
                }

                if let inspectPath, !inspectPath.isEmpty {
                    HygieneMicroIconButton(
                        systemName: "folder",
                        size: 22,
                        tint: PulsePalette.secondaryText,
                        helpText: "在 Finder 中查看当前会话磁盘占用目录"
                    ) {
                        store.revealSessionFootprintInFinder(path: inspectPath)
                    }
                }

                if !trashablePaths.isEmpty {
                    sessionTempTrashButton(for: hygiene, paths: trashablePaths, compact: false)
                }

                HygieneMicroIconButton(
                    systemName: "xmark",
                    size: 22,
                    tint: PulsePalette.metaText,
                    helpText: "稍后提醒"
                ) {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        store.snoozeSessionHygiene(
                            sessionId: hygiene.sessionId,
                            currentTurnCount: hygiene.turnCount
                        )
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(isProactiveIdleHint ? Color.white.opacity(0.028) : PulsePalette.warn.opacity(0.06))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isProactiveIdleHint ? Color.clear : PulsePalette.warn.opacity(0.18), lineWidth: 0.5)
            )
        }
    }

    private func sessionHygieneTooltip(_ hygiene: SessionHygieneReport) -> String {
        var lines: [String] = []
        let headline = hygiene.headline.trimmingCharacters(in: .whitespacesAndNewlines)
        let summary = hygiene.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        if !headline.isEmpty {
            lines.append(headline)
        }
        if !summary.isEmpty && summary != headline {
            lines.append(summary)
        }
        for reason in hygiene.reasons {
            let label = reason.label.trimmingCharacters(in: .whitespacesAndNewlines)
            let detail = reason.detail.trimmingCharacters(in: .whitespacesAndNewlines)
            if !label.isEmpty && !detail.isEmpty {
                lines.append("• \(label)：\(detail)")
            } else if !detail.isEmpty {
                lines.append("• \(detail)")
            } else if !label.isEmpty {
                lines.append("• \(label)")
            }
        }
        return lines.joined(separator: "\n")
    }

    private var owningWorkspace: WorkspaceSummary? {
        store.workspaces.first(where: { $0.waves.contains(where: { $0.id == wave.id }) })
            ?? store.selectedWorkspace
    }

    private var hasPendingInteractionForCurrentWorkspace: Bool {
        let alive = store.pendingInteractions.filter { !$0.isExpired() }
        guard !alive.isEmpty else { return false }
        guard let workspace = owningWorkspace else { return true }

        let waveSessionIds = Set([wave.primarySessionId] + wave.workers.map(\.sessionId))
        return alive.contains { request in
            if !request.sessionId.isEmpty, waveSessionIds.contains(request.sessionId) {
                return true
            }
            if !request.cwd.isEmpty, request.cwd == workspace.cwd {
                return true
            }
            let project = request.displayProjectName
            if !project.isEmpty, project == workspace.projectName {
                return true
            }
            if request.cwd.isEmpty,
               request.sessionId.isEmpty,
               request.agentType.lowercased() == "antigravity",
               workspace.agentTypes.contains(where: { $0.lowercased() == "antigravity" }) {
                return true
            }
            return false
        }
    }

    @ViewBuilder
    private var nativeWaitingUserStrip: some View {
        if wave.isRunning,
           statusKind == .waitingUser,
           store.pendingInteractions.isEmpty,
           unifiedRunningAlertEntries.isEmpty,
           !store.isWaveWaitingUserSuppressedByForeground(wave, in: owningWorkspace) {
            let workspace = owningWorkspace
            let waitingSession = store.waitingUserSession(for: wave, in: workspace)
            let promptText = waitingSession?.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
            let reason = (promptText?.isEmpty == false ? promptText! : nil)
                ?? "等待你在宿主窗口确认工具或命令授权，确认后将自动继续"
            let waitingAgentType: String = {
                if let type = waitingSession?.agentType, !type.isEmpty { return type }
                if let type = wave.orchestratorAgentType, !type.isEmpty { return type }
                if let type = workspace?.agentTypes.first, !type.isEmpty { return type }
                return "antigravity"
            }()
            let candidateIds = Self.dedupedNonEmptyIds([
                waitingSession?.sessionId,
                waitingSession?.parentSessionId,
                wave.primarySessionId,
                workspace?.primarySessionId,
            ].compactMap { $0 })

            HStack(alignment: .center, spacing: 8) {
                Image(systemName: "macwindow.on.rectangle")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PulsePalette.sky)

                Text(reason)
                    .font(NotchTypography.rowSecondary)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                InteractionActionButton(
                    title: "去原窗口确认",
                    tint: PulsePalette.sky,
                    style: .filled
                ) {
                    store.activateSessionPanel(
                        sessionIds: candidateIds,
                        projectName: workspace?.projectName ?? "",
                        cwd: workspace?.cwd ?? "",
                        agentType: waitingAgentType
                    )
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.sky.opacity(0.08))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(PulsePalette.sky.opacity(0.24), lineWidth: 1)
            )
        }
    }

    @ViewBuilder
    private var historicalTrapStrip: some View {
        if let trap = wave.historicalTrap,
           wave.isRunning || wave.deliveryReceipt?.isFailingExit == true || wave.health == .alert {
            HistoricalTrapStrip(
                trap: trap,
                onCopySuggestion: { prompt in
                    store.copyToClipboard(prompt, toast: "避坑指令已复制 ✓")
                }
            )
        }
    }

    static func resolveStalledAlertPresentation(
        guardrail: GuardrailAlert,
        wave: WorkWave,
        reason: String
    ) -> (badge: String, location: String?) {
        let isCommandStall = reason.contains("已跑 ") || reason.contains("调用命令") || reason.contains("运行 ")
        let trimmedHint = guardrail.actionHint?.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitHint = (trimmedHint?.isEmpty == false) ? trimmedHint : nil

        if !guardrail.isRed {
            let badge = isCommandStall ? "耗时偏长" : "进展偏慢"
            return (badge, explicitHint ?? "暂无需介入 · 等待工具超时自动回收")
        }

        let badge = isCommandStall ? "命令卡住" : "响应停滞"
        if isCommandStall && wave.isHeadlessOrchestrated {
            let location = shouldShowUnifiedLiveSteeringTriggers(for: wave)
                ? "可点右上角「···」暂停下一步，或结束后发评论返工"
                : "命令疑似挂起，可点右侧「发评论返工」唤醒重跑"
            return (badge, location)
        }
        if let explicitHint {
            return (badge, explicitHint)
        }
        guard isCommandStall else {
            return (badge, nil)
        }

        let isIDEHost = isIDEOrchestratedOrHostedWave(wave)
        if isIDEHost {
            let location = reason.contains("子任务")
                ? "子任务疑似死挂 · 复制止损指令发给主控中止或重派"
                : "疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏"
            return (badge, location)
        }
        return (badge, "不会自动恢复 · 切终端按 Esc 中断，再粘纠偏")
    }

    private static func isIDEOrchestratedOrHostedWave(_ wave: WorkWave) -> Bool {
        let ideHosts: Set<String> = ["antigravity", "agy", "cursor", "windsurf", "workbuddy", "codebuddy"]
        func matchesIDEHost(_ raw: String) -> Bool {
            let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !normalized.isEmpty else { return false }
            if ideHosts.contains(normalized) { return true }
            return ideHosts.contains(where: { host in
                normalized.hasPrefix("\(host)-") || normalized.hasPrefix("\(host)_") || normalized.hasPrefix("\(host) ")
            })
        }

        if let orchestrator = wave.orchestratorAgentType, matchesIDEHost(orchestrator) {
            return true
        }
        return wave.agentTypes.contains(where: matchesIDEHost)
    }

    private var unifiedRunningAlertEntries: [UnifiedAlertEntry] {
        guard wave.isRunning || wave.activeGuardrail?.code == "stalled" else { return [] }
        var items: [UnifiedAlertEntry] = []

        // 1. 并发文件撞车（仅当未渲染 FileConflictBanner 且未在工作区顶部单独展示时并入）
        // 当 !suppressFileConflictGuardrail 且 activeConflicts 非空时，卡片上方已渲染带「隔离到 Worktree」的 FileConflictBanner，此处不再重复。
        _ = workspaceFileConflicts

        // 2. 仓库声明式红线违约（去重 location 后缀）
        let violations = wave.policyViolations ?? []
        for violation in violations {
            let cleanReason = stripRedundantLocationSuffix(violation.reason, location: violation.locationLabel)
            items.append(
                UnifiedAlertEntry(
                    id: "policy:\(violation.id)",
                    kind: .policy,
                    isRed: violation.isRed,
                    badge: violation.isRed ? "红线违约" : "规范提醒",
                    location: violation.locationLabel,
                    reason: cleanReason.isEmpty ? violation.ruleId : cleanReason,
                    prompt: violation.fixPrompt
                )
            )
        }

        // 3. 其它运行期护栏（如 stalled / error_loop / churn_while_failing / unverified_burst）
        // 严格跳过已被上方并入的 policy_violation 与 file_conflict，杜绝重复渲染！
        // 若当前工作区顶部正展示交互确认卡，则跳过 stalled / 命令卡住告警避免视觉打架。
        let activeConflicts: [FileConflictDetail] = {
            if let own = wave.fileConflicts, !own.isEmpty { return own }
            return workspaceFileConflicts ?? []
        }()
        if let guardrail = wave.activeGuardrail {
            let coveredByPolicy = guardrail.code == "policy_violation" && !violations.isEmpty
            let coveredByConflict = guardrail.isFileConflict && (!activeConflicts.isEmpty || suppressFileConflictGuardrail)
            let isStalled = guardrail.code == "stalled"
            let suppressedByPendingInteraction = isStalled && hasPendingInteractionForCurrentWorkspace
            if !coveredByPolicy && !coveredByConflict && !suppressedByPendingInteraction {
                let reason = readableWaveText(guardrail.reason)
                    ?? guardrail.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                if !reason.isEmpty {
                    let presentation: (badge: String, location: String?) = isStalled
                        ? Self.resolveStalledAlertPresentation(guardrail: guardrail, wave: wave, reason: reason)
                        : (guardrail.isRed ? "运行告警" : "提示", nil)
                    items.append(
                        UnifiedAlertEntry(
                            id: "guardrail:\(guardrail.code)",
                            kind: .guardrail,
                            isRed: guardrail.isRed,
                            badge: presentation.badge,
                            location: presentation.location,
                            reason: reason,
                            prompt: guardrail.steeringPrompt
                        )
                    )
                }
            }
        }

        return items
    }

    @ViewBuilder
    private var finishedPolicyViolationsStrip: some View {
        if !wave.isRunning {
            let violations = visiblePolicyViolations
            if !violations.isEmpty {
                // 若上方 DeliveryReceiptStrip 已有追问按钮，此处只展精确行号明细、不再重复摆第二排复制按钮。
                let receiptHasAction = activeDeliveryReceipt?.followUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                PolicyViolationsStrip(
                    violations: violations,
                    showCopyButtons: !receiptHasAction,
                    onCopyFix: { prompt in
                        store.copyToClipboard(prompt, toast: "已复制红线修复指令 ✓")
                        Self.recordCopySteering(
                            for: wave,
                            in: store,
                            workspaceCwd: owningWorkspace?.cwd,
                            workspaceProjectName: owningWorkspace?.projectName,
                            prompt: prompt
                        )
                    }
                )
            }
        }
    }

    // MARK: - ① 头部：统一左侧 3D 手办 + 状态行（含右侧无框示波器）+ 全宽标题焦点

    private var hasPendingInteractionForThisWave: Bool {
        let alive = store.pendingInteractions.filter { !$0.isExpired() }
        guard !alive.isEmpty else { return false }
        let waveSessionIds = Set(([wave.primarySessionId] + wave.workers.map(\.sessionId)).filter { !$0.isEmpty })
        if alive.contains(where: { !$0.sessionId.isEmpty && waveSessionIds.contains($0.sessionId) }) {
            return true
        }
        guard wave.isRunning || isFocusCard else { return false }
        return alive.contains { request in
            guard request.sessionId.isEmpty else { return false }
            return hasPendingInteractionForCurrentWorkspace
        }
    }

    private var isWaitingUserForWave: Bool {
        hasPendingInteractionForThisWave || statusKind == .waitingUser
    }

    private var isAlertForWave: Bool {
        wave.health == .alert
            || alertIsCritical
            || statusKind == .stalled
            || statusKind == .failingLoop
            || statusKind == .failingExit
            || statusKind == .llmStopError
    }

    /// 心电示波器仅在活体运行 / 等待人工确认时展示（任务已结束不再拉尴尬静态平线）。
    static func shouldShowInlinePulseMonitor(
        isRunning: Bool,
        isWaitingUser: Bool
    ) -> Bool {
        isRunning || isWaitingUser
    }

    private var shouldShowInlinePulseMonitor: Bool {
        Self.shouldShowInlinePulseMonitor(
            isRunning: wave.isRunning,
            isWaitingUser: isWaitingUserForWave
        )
    }

    private func headerZone(
        headlineText: String?,
        triggerLine: String?,
        canDiagnose: Bool,
        embedsReceiptInHeader: Bool,
        settledSummaryInHeader: String?
    ) -> some View {
        let showRolloverCallout = isShowingSessionHygieneRolloverCallout
        let hasSecondaryHeaderContent = headlineText != nil
            || hasVisibleMulticaHeaderBadges
            || embedsReceiptInHeader
        let mascotSize: CGFloat = hasSecondaryHeaderContent ? 52 : 44

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 12) {
                mascotNarrateButton(size: mascotSize, canDiagnose: canDiagnose)

                VStack(alignment: .leading, spacing: 4) {
                    if embedsReceiptInHeader {
                        deliveryReceiptStrip(embeddedInHeader: true)
                    } else {
                        statusRow(settledSummaryInHeader: settledSummaryInHeader)

                        if let issue = wave.multicaIssue {
                            multicaHeaderBadges(issue)
                        }

                        headlineBlock(headlineText: headlineText, triggerLine: triggerLine)
                    }
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            }

            if showRolloverCallout {
                sessionHygieneMascotCallout
            }
        }
    }

    private var trailingHeaderActionControls: some View {
        HStack(alignment: .center, spacing: 5) {
            interactiveSteeringInlineTriggers

            settledMulticaReworkInlineTrigger

            sessionHygieneInlineTrashButton

            if Self.shouldShowJumpToHostButton(
                wave: wave,
                matchesMulticaBanner: isMatchingMulticaBanner,
                hasMulticaBanner: hasMulticaBannerContext
            ) {
                jumpToHostInlineButton
            }
        }
        .fixedSize()
    }

    private func statusRow(settledSummaryInHeader: String?) -> some View {
        HStack(alignment: .center, spacing: 6) {
            if shouldShowInlinePulseMonitor {
                // 运行态：左段锚点 + 中段弹性满宽动态心电图 + 右段贴缘操作组
                statusChip
                    .layoutPriority(2)

                if wave.isHeadlessOrchestrated && !hasMulticaBannerContext {
                    headlessOrchestratedPill
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                if let worktreeMeta = resolvedWorktreeMeta, worktreeMeta.isWorktree {
                    worktreeHeaderBadge(meta: worktreeMeta)
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                liveTelemetryLabel

                sessionHygieneLiveCapsule
                    .fixedSize()
                    .layoutPriority(1.5)

                if isDiagnosingThisWave {
                    HStack(spacing: 3) {
                        Image(systemName: "doc.text.magnifyingglass")
                            .font(.system(size: 9, weight: .semibold))
                        Text("解读中…")
                            .font(NotchTypography.rowSecondary)
                    }
                    .foregroundStyle(PulsePalette.sky.opacity(0.88))
                    .lineLimit(1)
                    .fixedSize()
                    .transition(.opacity)
                }

                sessionHygieneWatchInlineLabel

                WaveInlinePulseMonitorView(
                    wave: wave,
                    hasPendingInteraction: isWaitingUserForWave,
                    isAlert: isAlertForWave,
                    isPaused: !store.isExpanded || !store.visualExpanded
                )
                .layoutPriority(1)

                trailingHeaderActionControls
                    .layoutPriority(2)
            } else {
                // 已结束且无内嵌交付回执：左段显示本轮结论或异常状态 + 右段柔和耗时与跳转（无静态平线）
                if Self.shouldShowStatusTextLabel(for: statusKind) {
                    statusChip
                        .layoutPriority(2)
                } else {
                    HStack(alignment: .center, spacing: 5) {
                        Image(systemName: statusKind == .verifiedPass ? "checkmark.seal.fill" : "checkmark.circle")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(statusKind == .verifiedPass ? PulsePalette.emerald : PulsePalette.secondaryText)

                        Text(settledSummaryInHeader ?? "本轮已完成")
                            .font(NotchTypography.rowPrimary)
                            .foregroundStyle(settledSummaryInHeader != nil ? PulsePalette.bodyText : PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .help(settledSummaryInHeader ?? statusLabel)
                    .layoutPriority(1)
                }

                if wave.isHeadlessOrchestrated && !hasMulticaBannerContext {
                    headlessOrchestratedPill
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                if let worktreeMeta = resolvedWorktreeMeta, worktreeMeta.isWorktree {
                    worktreeHeaderBadge(meta: worktreeMeta)
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                liveTelemetryLabel

                if isDiagnosingThisWave {
                    HStack(spacing: 3) {
                        Image(systemName: "doc.text.magnifyingglass")
                            .font(.system(size: 9, weight: .semibold))
                        Text("解读中…")
                            .font(NotchTypography.rowSecondary)
                    }
                    .foregroundStyle(PulsePalette.sky.opacity(0.88))
                    .lineLimit(1)
                    .fixedSize()
                    .transition(.opacity)
                }

                Spacer(minLength: 8)

                if !Self.shouldShowStatusTextLabel(for: statusKind), let duration = wave.durationSeconds {
                    Text(compactDurationText(duration))
                        .font(NotchTypography.rowSecondaryMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                        .layoutPriority(2)
                }

                trailingHeaderActionControls
                    .layoutPriority(2)
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .animation(reduceMotion ? nil : NotchMotion.stateChange, value: isDiagnosingThisWave)
    }

    @ViewBuilder
    private func headlineBlock(headlineText: String?, triggerLine: String?) -> some View {
        if let headlineText {
            VStack(alignment: .leading, spacing: 3) {
                Text(headlineText)
                    .font(NotchTypography.heroTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineSpacing(3)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let triggerLine {
                    Text(triggerLine)
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func mascotNarrateButton(size: CGFloat, canDiagnose: Bool) -> some View {
        InteractiveMascotNarrateButton(
            agentType: headerAgentType,
            isProcessing: wave.isRunning || isDiagnosingThisWave,
            isRunning: wave.isRunning,
            isVisible: store.isExpanded,
            size: size,
            canDiagnose: canDiagnose,
            isInterpreted: wave.hasRealAiNarrative,
            isDiagnosing: isDiagnosingThisWave,
            onTriggerDiagnosis: triggerWaveDiagnosis
        )
        .contextMenu { mascotContextMenu }
    }

    @ViewBuilder
    private var mascotContextMenu: some View {
        Button {
            store.activateWavePanel(wave, workspace: store.selectedWorkspace ?? owningWorkspace)
        } label: {
            Label("跳回原窗口 ↗", systemImage: "arrow.up.forward")
        }
    }

    // MARK: - 静态规则判断（Multica 去重与统一纠偏/返工口径）

    static func matchesMulticaBanner(
        issue: MulticaIssueContext?,
        bannerIdentifier: String?,
        bannerTitle: String?
    ) -> Bool {
        guard let issue else { return false }
        if let issueId = issue.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           let bannerId = bannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !issueId.isEmpty,
           !bannerId.isEmpty,
           issueId.caseInsensitiveCompare(bannerId) == .orderedSame {
            return true
        }
        if let issueTitle = issue.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           let bannerTitle = bannerTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !issueTitle.isEmpty,
           !bannerTitle.isEmpty,
           issueTitle == bannerTitle {
            return true
        }
        return false
    }

    static func shouldShowJumpToHostButton(
        wave: WorkWave,
        matchesMulticaBanner: Bool,
        hasMulticaBanner: Bool = false
    ) -> Bool {
        !(wave.isHeadlessOrchestrated && (matchesMulticaBanner || hasMulticaBanner))
    }

    static func shouldShowMulticaIdentifierBadge(issue: MulticaIssueContext, bannerIdentifier: String?) -> Bool {
        guard let issueId = issue.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !issueId.isEmpty else {
            return false
        }
        guard let bannerId = bannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !bannerId.isEmpty else {
            return true
        }
        return issueId.caseInsensitiveCompare(bannerId) != .orderedSame
    }

    static func shouldHideHeadlineAsDuplicate(headlineText: String?, bannerTitle: String?) -> Bool {
        guard let headline = headlineText?.trimmingCharacters(in: .whitespacesAndNewlines),
              let banner = bannerTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
              !headline.isEmpty,
              !banner.isEmpty else {
            return false
        }
        return headline.caseInsensitiveCompare(banner) == .orderedSame
    }

    static func shouldShowUnifiedLiveSteeringTriggers(for wave: WorkWave) -> Bool {
        wave.isRunning && wave.supportsLiveSteering && wave.pendingHeadlessSteering == nil
    }

    static func shouldShowSettledMulticaReworkTrigger(for wave: WorkWave) -> Bool {
        wave.isHeadlessOrchestrated
            && !wave.isRunning
            && !(wave.multicaIssue?.issueId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    private var hasMulticaBannerContext: Bool {
        let hasId = !(multicaBannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasTitle = !(multicaBannerTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return hasId || hasTitle
    }

    private var isMatchingMulticaBanner: Bool {
        Self.matchesMulticaBanner(
            issue: wave.multicaIssue,
            bannerIdentifier: multicaBannerIdentifier,
            bannerTitle: multicaBannerTitle
        )
    }

    private static func sanitizedTargetRepo(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        let lowered = trimmed.lowercased()
        if lowered == "workdir" || lowered == "workspace" {
            return nil
        }
        if UUID(uuidString: trimmed) != nil && trimmed.count == 36 {
            return nil
        }
        if trimmed.count >= 16 && trimmed.allSatisfy(\.isHexDigit) {
            return nil
        }
        return trimmed
    }

    private var hasVisibleMulticaHeaderBadges: Bool {
        guard let issue = wave.multicaIssue else { return false }
        let showIdentifier = Self.shouldShowMulticaIdentifierBadge(
            issue: issue,
            bannerIdentifier: multicaBannerIdentifier
        )
        let identifier = showIdentifier ? issue.identifier?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        let trigger = issue.triggerLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let repo = Self.sanitizedTargetRepo(issue.targetRepo)
        return (identifier?.isEmpty == false) || (trigger?.isEmpty == false) || (repo?.isEmpty == false)
    }

    @ViewBuilder
    private func multicaHeaderBadges(_ issue: MulticaIssueContext) -> some View {
        let showIdentifier = Self.shouldShowMulticaIdentifierBadge(
            issue: issue,
            bannerIdentifier: multicaBannerIdentifier
        )
        let identifier = showIdentifier ? issue.identifier?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        let issueUrl = issue.issueUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trigger = issue.triggerLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let repo = Self.sanitizedTargetRepo(issue.targetRepo)

        if (identifier?.isEmpty == false) || (trigger?.isEmpty == false) || (repo?.isEmpty == false) {
            HStack(spacing: 4) {
                if let identifier, !identifier.isEmpty {
                    let badge = HStack(spacing: 2) {
                        Text(identifier)
                            .font(NotchTypography.microBadgeMonoStrong)
                            .monospacedDigit()
                        if let issueUrl, !issueUrl.isEmpty {
                            Image(systemName: "arrow.up.forward")
                                .font(.system(size: 9, weight: .semibold))
                        }
                    }
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(PulsePalette.sky.opacity(0.14))
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()

                    if let issueUrl, !issueUrl.isEmpty {
                        Button {
                            store.openExternalURL(issueUrl)
                        } label: {
                            badge
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("在浏览器打开 \(identifier)")
                    } else {
                        badge
                    }
                }

                if let trigger, !trigger.isEmpty {
                    Text(trigger)
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(Color.white.opacity(0.07))
                        )
                        .fixedSize()
                        .help("本轮任务的触发来源：\(trigger)")
                }

                if let repo, !repo.isEmpty {
                    HStack(spacing: 2) {
                        Image(systemName: "folder")
                            .font(.system(size: 9, weight: .medium))
                        Text(repo)
                            .font(NotchTypography.microBadgeMedium)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .foregroundStyle(PulsePalette.metaText)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        Capsule(style: .continuous)
                            .fill(Color.white.opacity(0.05))
                    )
                    .help("代码仓库：\(repo)")
                }
            }
        }
    }

    private var jumpToHostInlineButton: some View {
        let hasIssueUrl = !(wave.multicaIssue?.issueUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let helpText = hasIssueUrl ? "在浏览器打开 Multica Issue" : "点击切换到对应的 Agent 宿主窗口面板"
        return JumpToHostInlineButton(helpText: helpText) {
            if store.activeOnboardingStep == .jumpToHost {
                store.advanceOnboardingStep()
            }
            store.activateWavePanel(wave, workspace: store.selectedWorkspace ?? owningWorkspace)
        }
    }

    private static func dedupedNonEmptyIds(_ rawIds: [String]) -> [String] {
        var seen = Set<String>()
        return rawIds
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    private var statusChip: some View {
        let tint = statusTint
        let totalStartedAt = wave.startedAt > 0 ? wave.startedAt : liveStepStartedAt
        let showTextLabel = Self.shouldShowStatusTextLabel(for: statusKind)

        return HStack(alignment: .center, spacing: 5) {
            if showTextLabel {
                Image(systemName: statusIcon)
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(tint)

                Text(statusLabel)
                    .font(NotchTypography.sectionHeader)
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .fixedSize()
            }

            if statusKind.isActiveRunning, totalStartedAt > 0 {
                if showTextLabel {
                    Text("·")
                        .font(NotchTypography.rowSecondaryStrong)
                        .foregroundStyle(PulsePalette.tertiaryText)
                }
                LiveElapsedText(
                    startedAtMs: totalStartedAt,
                    prefix: "",
                    stuckThresholdSeconds: .infinity,
                    isPaused: !store.visualExpanded
                )
            } else if let duration = wave.durationSeconds {
                if showTextLabel {
                    Text("·")
                        .font(NotchTypography.rowSecondaryStrong)
                        .foregroundStyle(PulsePalette.tertiaryText)
                }
                Text(compactDurationText(duration))
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize()
            }
        }
        .fixedSize()
        .help(statusLabel)
    }

    @ViewBuilder
    private var liveTelemetryLabel: some View {
        if let telemetry = wave.liveTelemetry,
           let summary = Self.liveTelemetrySummaryText(
               for: telemetry,
               isRunning: wave.isRunning,
               showSessionTokenUsage: store.showSessionTokenUsage
           ) {
            let tint: Color = {
                guard wave.isRunning, let alert = telemetry.budgetAlert else { return PulsePalette.metaText }
                return alert.isRed ? PulsePalette.coral : PulsePalette.warn
            }()

            HStack(alignment: .center, spacing: 5) {
                Text("·")
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.tertiaryText)

                Text(summary)
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .help(WaveTelemetryFormatter.tooltipText(telemetry))
        }
    }

    static func liveTelemetrySummaryText(
        for telemetry: WaveLiveTelemetry?,
        isRunning: Bool,
        showSessionTokenUsage: Bool
    ) -> String? {
        guard showSessionTokenUsage, let telemetry else { return nil }
        return WaveTelemetryFormatter.compactSummary(telemetry, includeCost: !isRunning)
    }

    static func sessionHygieneLivePillText(for hygiene: SessionHygieneReport) -> String? {
        guard hygiene.isRolloverRecommended else { return nil }
        let copy = SessionHygieneRolloverCopy.resolve(for: hygiene)
        return copy.isCompactRecoverable ? "收口后可 /compact" : "建议收口后换窗"
    }

    static func sessionHygieneWatchInlineText(for hygiene: SessionHygieneReport) -> String? {
        guard hygiene.isWatch,
              !hygiene.reasons.contains(where: { $0.code == "idle_cache_cold" }) else {
            return nil
        }
        let summaryText = hygiene.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let headlineText = hygiene.headline.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayText = !summaryText.isEmpty ? summaryText : headlineText
        guard !displayText.isEmpty else { return nil }
        return "· \(displayText)"
    }

    @ViewBuilder
    private var sessionHygieneLiveCapsule: some View {
        if wave.isRunning,
           let hygiene = wave.sessionHygiene,
           let pillText = Self.sessionHygieneLivePillText(for: hygiene) {
            let tier = SessionHygieneRolloverCopy.resolve(for: hygiene).tier
            let pillTint: Color = {
                switch tier {
                case .compactRecoverable: return PulsePalette.sky
                case .rolloverRecommended: return PulsePalette.warn
                case .urgentRollover: return PulsePalette.coral
                }
            }()
            Text(pillText)
                .font(NotchTypography.microBadge)
                .foregroundStyle(pillTint)
                .lineLimit(1)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    Capsule(style: .continuous)
                        .fill(pillTint.opacity(0.13))
                )
                .fixedSize()
                .help(sessionHygieneTooltip(hygiene))
        }
    }

    @ViewBuilder
    private var sessionHygieneWatchInlineLabel: some View {
        if !wave.isRunning,
           let hygiene = wave.sessionHygiene,
           !store.isSessionHygieneSnoozed(sessionId: hygiene.sessionId, currentTurnCount: hygiene.turnCount),
           let inlineText = Self.sessionHygieneWatchInlineText(for: hygiene) {
            Text(inlineText)
                .font(NotchTypography.rowSecondaryRegular)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .help(sessionHygieneTooltip(hygiene))
        }
    }

    @ViewBuilder
    private var sessionHygieneInlineTrashButton: some View {
        if !wave.isRunning,
           !isShowingSessionHygieneRolloverStrip,
           let hygiene = wave.sessionHygiene,
           !hygiene.isRolloverRecommended {
            let trashablePaths = trashableTempPaths(for: hygiene)
            if !trashablePaths.isEmpty {
                sessionTempTrashButton(for: hygiene, paths: trashablePaths, compact: true)
            }
        }
    }

    private func trashableTempPaths(for hygiene: SessionHygieneReport) -> [String] {
        guard !store.cleanedHygieneSessionIds.contains(hygiene.sessionId) else { return [] }
        return (hygiene.trashablePaths ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func cleanTempFiles(for hygiene: SessionHygieneReport, paths: [String]) {
        store.trashSessionTempFiles(
            sessionId: hygiene.sessionId,
            paths: paths,
            workspaceCwd: owningWorkspace?.cwd
        )
    }

    private func sessionTempTrashTooltip(for hygiene: SessionHygieneReport, count: Int) -> String {
        if let bytes = hygiene.tempFileBytes, bytes > 0 {
            let sizeText = ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
            return "安全移入废纸篓（\(count) 项，约 \(sizeText)，可在 macOS 废纸篓随时还原，绝不触碰源码与会话日志）"
        }
        return "安全移入废纸篓（\(count) 项临时文件，可在 macOS 废纸篓随时还原，绝不触碰源码与会话日志）"
    }

    private func sessionTempTrashButton(
        for hygiene: SessionHygieneReport,
        paths: [String],
        compact: Bool
    ) -> some View {
        SessionTempTrashButton(
            count: paths.count,
            compact: compact,
            helpText: sessionTempTrashTooltip(for: hygiene, count: paths.count)
        ) {
            cleanTempFiles(for: hygiene, paths: paths)
        }
    }

    private func triggerWaveDiagnosis() {
        guard !isDiagnosingThisWave else { return }
        isDiagnosingThisWave = true
        if wave.workers.isEmpty {
            store.requestDiagnose(sessionId: wave.primarySessionId, turnId: wave.primaryTurnId)
        } else {
            for worker in wave.workers {
                store.requestDiagnose(sessionId: worker.sessionId, turnId: worker.turnId)
            }
        }
        if store.activeOnboardingStep == .mascotNarrate {
            store.advanceOnboardingStep()
        }
        diagnosisResetTask?.cancel()
        diagnosisResetTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled else { return }
            isDiagnosingThisWave = false
        }
    }

    // MARK: - Phase 5 (S4) / 6A: Unified Live Steering & Headless Controls

    private var steeringWorkspaceCwd: String {
        (owningWorkspace?.cwd ?? store.selectedWorkspace?.cwd ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var steeringSessionId: String? {
        let rawSessionId = wave.primarySessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        return rawSessionId.isEmpty ? nil : rawSessionId
    }

    private var steeringCapabilityNote: String? {
        let trimmed = wave.steeringCapabilities?.note?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == false) ? trimmed : nil
    }

    private var headlessOrchestratedPill: some View {
        HStack(spacing: 3) {
            Image(systemName: "cloud.fill")
                .font(.system(size: 9, weight: .semibold))
            Text("后台自动运行")
                .font(NotchTypography.microBadge)
                .lineLimit(1)
        }
        .foregroundStyle(PulsePalette.secondaryText)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(
            Capsule(style: .continuous)
                .fill(Color.white.opacity(0.06))
        )
        .fixedSize()
        .help("由后台任务编排器自动执行")
    }

    private var resolvedWorktreeMeta: WorktreeMeta? {
        wave.worktreeMeta ?? owningWorkspace?.worktreeMeta
    }

    private static func shortWorktreeBranchName(_ rawBranch: String?) -> String {
        let trimmed = rawBranch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let stripped = trimmed.hasPrefix("refs/heads/")
            ? String(trimmed.dropFirst("refs/heads/".count))
            : trimmed
        return stripped.isEmpty ? "worktree" : stripped
    }

    private func worktreeHeaderBadge(meta: WorktreeMeta) -> some View {
        let shortBranch = Self.shortWorktreeBranchName(meta.branch)
        return HStack(spacing: 3) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 9, weight: .semibold))
            Text(shortBranch)
                .font(NotchTypography.microBadgeMono)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .foregroundStyle(PulsePalette.secondaryText)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(
            Capsule(style: .continuous)
                .fill(Color.white.opacity(0.06))
        )
        .frame(maxWidth: 132)
        .fixedSize(horizontal: false, vertical: true)
        .help("独立分支副本目录：\(meta.branch ?? shortBranch)")
    }

    @ViewBuilder
    private var fileConflictIsolationStrip: some View {
        let activeConflicts: [FileConflictDetail] = {
            if let own = wave.fileConflicts, !own.isEmpty { return own }
            return workspaceFileConflicts ?? []
        }()
        if !activeConflicts.isEmpty {
            let workspaceCwd = steeringWorkspaceCwd
            let isIsolating = !workspaceCwd.isEmpty && store.worktreeBusyPaths.contains(workspaceCwd)
            let isolateAction: (() -> Void)? = !workspaceCwd.isEmpty ? {
                triggerIsolateWorktree(repoRoot: workspaceCwd, conflicts: activeConflicts)
            } : nil

            if !suppressFileConflictGuardrail {
                let fallbackPrompt = "检测到并发文件冲突（\(activeConflicts.prefix(3).map(\.fileName).joined(separator: ", "))），请先暂停继续写入冲突文件，核对 git diff 后再继续。"
                let prompt = workspaceConflictPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
                FileConflictBanner(
                    conflicts: activeConflicts,
                    activeConflictPrompt: (prompt?.isEmpty == false ? prompt : fallbackPrompt),
                    workspaceCwd: workspaceCwd,
                    onCopyPrompt: { text in
                        store.copyToClipboard(text, toast: "避让指令已复制 ✓")
                    },
                    onFocusSession: { sessionId in
                        focusConflictSession(sessionId)
                    },
                    onIsolateWorktree: isolateAction,
                    isIsolatingWorktree: isIsolating
                )
            } else if wave.isRunning, isFocusCard, let isolateAction {
                HStack(alignment: .center, spacing: 6) {
                    Image(systemName: "arrow.triangle.branch")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.sky)

                    Text("多个 AI 同时改文件时，可新建隔离副本目录并复制接力摘要")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    Button {
                        isolateAction()
                    } label: {
                        HStack(spacing: 3) {
                            if isIsolating {
                                ProgressView()
                                    .controlSize(.mini)
                                    .scaleEffect(0.6)
                                    .frame(width: 9, height: 9)
                            } else {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 9, weight: .semibold))
                            }
                            Text("新建隔离副本目录")
                                .font(NotchTypography.microBadge)
                                .lineLimit(1)
                        }
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.14))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(isIsolating)
                    .opacity(isIsolating ? 0.6 : 1.0)
                    .help("创建独立 Git 分支目录并复制接力指令，需手动去新目录继续，不会自动迁移当前窗口")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.06))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(PulsePalette.sky.opacity(0.18), lineWidth: 1)
                )
            }
        }
    }

    @ViewBuilder
    private var worktreeCreatedQuickAccessStrip: some View {
        if let createdPath = store.lastCreatedWorktreePath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !createdPath.isEmpty {
            let workspaceCwd = steeringWorkspaceCwd
            let resultMainRepo = store.lastWorktreeActionResult?.mainRepoRoot?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let matchesWorkspace = workspaceCwd.isEmpty
                || resultMainRepo.isEmpty
                || resultMainRepo == workspaceCwd
                || createdPath == workspaceCwd
            if matchesWorkspace {
                let branchLabel = Self.shortWorktreeBranchName(store.lastCreatedWorktreeBranch)
                HStack(alignment: .center, spacing: 6) {
                    Image(systemName: "arrow.triangle.branch")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.emerald)

                    Text("已新建隔离副本目录 · \(branchLabel)")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    Button {
                        store.openWorktreeInFinder(createdPath)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "folder")
                                .font(.system(size: 9, weight: .semibold))
                            Text("在 Finder 打开")
                                .font(NotchTypography.microBadge)
                                .lineLimit(1)
                        }
                        .foregroundStyle(PulsePalette.bodyText)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(0.07))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("在 Finder 中打开新建的隔离副本目录：\(createdPath)")

                    Button {
                        store.openWorktreeInTerminal(createdPath)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "terminal")
                                .font(.system(size: 9, weight: .semibold))
                            Text("在终端打开")
                                .font(NotchTypography.microBadge)
                                .lineLimit(1)
                        }
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.14))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("在终端打开新建的隔离副本目录：\(createdPath)")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(PulsePalette.emerald.opacity(0.07))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(PulsePalette.emerald.opacity(0.22), lineWidth: 1)
                )
            }
        }
    }

    @ViewBuilder
    private var siblingWorktreeOverlapStrip: some View {
        let overlaps = owningWorkspace?.siblingWorktreeOverlaps ?? wave.siblingWorktreeOverlaps ?? []
        if !overlaps.isEmpty {
            SiblingWorktreeOverlapBanner(overlaps: overlaps)
        }
    }

    @ViewBuilder
    private var worktreeSettledActionStrip: some View {
        if !wave.isRunning,
           let meta = resolvedWorktreeMeta,
           meta.isWorktree {
            let mainRepoRoot = meta.mainRepoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawBranch = meta.branch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let branch: String? = rawBranch.isEmpty ? nil : rawBranch
            if !mainRepoRoot.isEmpty, let branch {
                let workspaceCwd = steeringWorkspaceCwd
                let resolvedWorktreePath = !workspaceCwd.isEmpty
                    ? workspaceCwd
                    : ((store.lastCreatedWorktreeBranch == branch ? store.lastCreatedWorktreePath : nil) ?? "")
                let isBusy = !resolvedWorktreePath.isEmpty && store.worktreeBusyPaths.contains(resolvedWorktreePath)
                let shortBranch = Self.shortWorktreeBranchName(branch)
                let baseBranch = resolvedMainBranchName(mainRepoRoot: mainRepoRoot)
                let mergeBackLabel = baseBranch.map { "合并回 \($0)" } ?? "合并回主分支"
                let conflictFiles = Self.matchingWorktreeConflictFiles(
                    result: store.lastWorktreeActionResult,
                    worktreePath: resolvedWorktreePath,
                    branch: branch
                )

                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 6) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(PulsePalette.sky)

                        Text("副本分支 · \(shortBranch)")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                worktreeConfirmMode = (worktreeConfirmMode == .mergeBack) ? nil : .mergeBack
                            }
                        } label: {
                            HStack(spacing: 3) {
                                if isBusy && worktreeConfirmMode != .remove {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .scaleEffect(0.6)
                                        .frame(width: 8, height: 8)
                                } else {
                                    Image(systemName: "arrow.triangle.merge")
                                        .font(.system(size: 9, weight: .semibold))
                                }
                                Text(mergeBackLabel)
                                    .font(NotchTypography.microBadge)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(worktreeConfirmMode == .mergeBack ? PulsePalette.emerald : PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill((worktreeConfirmMode == .mergeBack ? PulsePalette.emerald : PulsePalette.sky).opacity(0.14))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                        .disabled(isBusy)
                        .opacity(isBusy ? 0.5 : 1.0)
                        .help("先为主仓拍安全快照，再将此分支\(mergeBackLabel)")

                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                worktreeConfirmMode = (worktreeConfirmMode == .remove) ? nil : .remove
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "trash")
                                    .font(.system(size: 9, weight: .semibold))
                                Text("清理副本目录")
                                    .font(NotchTypography.microBadge)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(worktreeConfirmMode == .remove ? PulsePalette.coral : PulsePalette.secondaryText)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(worktreeConfirmMode == .remove ? PulsePalette.coral.opacity(0.14) : Color.white.opacity(0.06))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                        .disabled(isBusy)
                        .opacity(isBusy ? 0.5 : 1.0)
                        .help("清理当前隔离副本工作目录")
                    }

                    if worktreeConfirmMode == .mergeBack {
                        HStack(alignment: .center, spacing: 6) {
                            Image(systemName: "camera.aperture")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(PulsePalette.emerald)

                            Text("合并前将自动给主仓拍安全快照")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            Button {
                                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                    worktreeConfirmMode = nil
                                }
                            } label: {
                                Text("取消")
                                    .font(NotchTypography.microBadgeMedium)
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .padding(.horizontal, 6)
                                    .frame(height: 22)
                                    .fixedSize()
                            }
                            .buttonStyle(TactileActionButtonStyle())
                            .focusable(false)
                            .focusEffectDisabled()

                            Button {
                                worktreeConfirmMode = nil
                                store.mergeWorktreeBack(
                                    mainRepoRoot: mainRepoRoot,
                                    worktreePath: resolvedWorktreePath,
                                    branch: branch,
                                    strategy: "merge_no_ff"
                                )
                            } label: {
                                Text("确认合并")
                                    .font(NotchTypography.microBadge)
                                    .foregroundStyle(PulsePalette.emerald)
                                    .padding(.horizontal, 8)
                                    .frame(height: 22)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(PulsePalette.emerald.opacity(0.16))
                                    )
                                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .fixedSize()
                            }
                            .buttonStyle(TactileActionButtonStyle())
                            .focusable(false)
                            .focusEffectDisabled()
                            .disabled(resolvedWorktreePath.isEmpty || isBusy)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.black.opacity(0.28))
                        )
                    }

                    if worktreeConfirmMode == .remove {
                        HStack(alignment: .center, spacing: 6) {
                            Button {
                                deleteBranchOnRemove.toggle()
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: deleteBranchOnRemove ? "checkmark.square.fill" : "square")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(deleteBranchOnRemove ? PulsePalette.amber : PulsePalette.secondaryText)
                                    Text("同时删除分支 \(shortBranch)")
                                        .font(NotchTypography.rowSecondary)
                                        .foregroundStyle(PulsePalette.bodyText)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                            .frame(maxWidth: .infinity, alignment: .leading)

                            Button {
                                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                    worktreeConfirmMode = nil
                                }
                            } label: {
                                Text("取消")
                                    .font(NotchTypography.microBadgeMedium)
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .padding(.horizontal, 6)
                                    .frame(height: 22)
                                    .fixedSize()
                            }
                            .buttonStyle(TactileActionButtonStyle())
                            .focusable(false)
                            .focusEffectDisabled()

                            Button {
                                worktreeConfirmMode = nil
                                store.removeWorktree(
                                    mainRepoRoot: mainRepoRoot,
                                    worktreePath: resolvedWorktreePath,
                                    deleteBranch: deleteBranchOnRemove,
                                    force: false
                                )
                            } label: {
                                Text("确认清理")
                                    .font(NotchTypography.microBadge)
                                    .foregroundStyle(PulsePalette.coral)
                                    .padding(.horizontal, 8)
                                    .frame(height: 22)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(PulsePalette.coral.opacity(0.16))
                                    )
                                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .fixedSize()
                            }
                            .buttonStyle(TactileActionButtonStyle())
                            .focusable(false)
                            .focusEffectDisabled()
                            .disabled(resolvedWorktreePath.isEmpty || isBusy)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.black.opacity(0.28))
                        )
                    }

                    if !conflictFiles.isEmpty {
                        HStack(alignment: .center, spacing: 5) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(PulsePalette.amber)

                            Text("合并冲突：")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.amber)
                                .fixedSize()

                            ForEach(Array(conflictFiles.prefix(3)), id: \.self) { path in
                                Text((path as NSString).lastPathComponent)
                                    .font(NotchTypography.microBadgeMono)
                                    .foregroundStyle(PulsePalette.primaryText)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(PulsePalette.amber.opacity(0.14))
                                    )
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }

                            if conflictFiles.count > 3 {
                                Text("等 \(conflictFiles.count) 个")
                                    .font(NotchTypography.microBadgeMedium)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.secondaryText)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.amber.opacity(0.08))
                        )
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.035))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(PulsePalette.sky.opacity(0.18), lineWidth: 0.5)
                )
            }
        }
    }

    private func resolvedMainBranchName(mainRepoRoot: String) -> String? {
        let normalizedRoot = mainRepoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedRoot.isEmpty else { return nil }
        if let mainWs = store.workspaces.first(where: {
            $0.cwd.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedRoot
        }),
           let rawBranch = mainWs.gitSummary?.branch?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawBranch.isEmpty {
            let stripped = rawBranch.hasPrefix("refs/heads/")
                ? String(rawBranch.dropFirst("refs/heads/".count))
                : rawBranch
            return stripped.isEmpty ? nil : stripped
        }
        return nil
    }

    private func focusConflictSession(_ sessionId: String) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        store.selectSession(trimmed)
        let workspace = owningWorkspace ?? store.selectedWorkspace
        let matchedSession = store.sessions.first(where: { $0.sessionId == trimmed })
        let matchedWorker = workspace?.waves.flatMap(\.workers).first(where: { $0.sessionId == trimmed })
        let agentType = matchedSession?.agentType
            ?? matchedWorker?.agentType
            ?? workspace?.agentTypes.first
            ?? "antigravity"
        let projectName = matchedSession?.projectName ?? workspace?.projectName ?? ""
        let cwd = matchedSession?.cwd ?? workspace?.cwd ?? steeringWorkspaceCwd
        store.activateSessionPanel(
            sessionIds: [trimmed],
            projectName: projectName,
            cwd: cwd,
            agentType: agentType,
            terminal: matchedSession?.terminal
        )
    }

    private func triggerIsolateWorktree(repoRoot: String, conflicts: [FileConflictDetail]) {
        let projectName = owningWorkspace?.projectName
            ?? URL(fileURLWithPath: repoRoot).lastPathComponent
        let goal = readableWaveText(wave.userPrompt) ?? readableWaveText(wave.title)
        let conflictingFiles = conflicts.map {
            $0.filePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? $0.fileName : $0.filePath
        }
        let branchSlug = Self.suggestedWorktreeBranchSlug(wave: wave, conflicts: conflicts)
        store.createIsolatedWorktree(
            repoRoot: repoRoot,
            projectName: projectName,
            branchSlug: branchSlug,
            goal: goal,
            conflictingFiles: conflictingFiles
        )
    }

    private static func suggestedWorktreeBranchSlug(
        wave: WorkWave,
        conflicts: [FileConflictDetail]
    ) -> String {
        let rawTitle = (wave.title.isEmpty ? wave.userPrompt : wave.title)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let asciiSlug = rawTitle
            .lowercased()
            .replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        if !asciiSlug.isEmpty {
            return String(asciiSlug.prefix(24))
        }
        if let firstFile = conflicts.first?.fileName.trimmingCharacters(in: .whitespacesAndNewlines),
           !firstFile.isEmpty {
            let fileSlug = firstFile
                .lowercased()
                .replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
                .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
            if !fileSlug.isEmpty {
                return "isolate-\(String(fileSlug.prefix(18)))"
            }
        }
        let fallbackId = wave.id
            .lowercased()
            .replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return fallbackId.isEmpty ? "isolate-worktree" : "isolate-\(String(fallbackId.prefix(16)))"
    }

    private static func matchingWorktreeConflictFiles(
        result: WorktreeActionResult?,
        worktreePath: String,
        branch: String
    ) -> [String] {
        guard let result,
              let conflicts = result.conflictFiles?
                  .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
                  .filter({ !$0.isEmpty }),
              !conflicts.isEmpty else {
            return []
        }
        let resultPath = result.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !worktreePath.isEmpty && !resultPath.isEmpty {
            return resultPath == worktreePath ? conflicts : []
        }
        let resultBranch = result.branch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !resultBranch.isEmpty {
            return resultBranch == branch ? conflicts : []
        }
        return conflicts
    }

    /// 统一有头/无头运行中波次默认折叠态的右置极轻中性三点触发器（零彩色描边，展开后选择插话纠偏或暂停下一步）。
    @ViewBuilder
    private var interactiveSteeringInlineTriggers: some View {
        if Self.shouldShowUnifiedLiveSteeringTriggers(for: wave) {
            let workspaceCwd = steeringWorkspaceCwd
            let isBusy = !workspaceCwd.isEmpty && store.isSteeringBusy(cwd: workspaceCwd, sessionId: steeringSessionId)
            let isActive = isSteeringMenuExpanded || isEditingSoftSteering || isConfirmingHardBrake

            SubtleHeaderIconButton(
                systemName: "ellipsis",
                isActive: isActive,
                isBusy: isBusy,
                helpText: "干预运行中的任务（插话纠偏或暂停下一步）",
                accessibilityLabel: "任务干预操作"
            ) {
                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                    if isActive {
                        isSteeringMenuExpanded = false
                        isEditingSoftSteering = false
                        isConfirmingHardBrake = false
                    } else {
                        isSteeringMenuExpanded = true
                    }
                }
            }
            .disabled(workspaceCwd.isEmpty || isBusy)
            .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
        }
    }

    @ViewBuilder
    private func pendingSteeringStrip(
        pending: PendingHeadlessSteeringSummary,
        workspaceCwd: String,
        resolvedSessionId: String?,
        isBusy: Bool
    ) -> some View {
        let isHardBrake = pending.mode == .hardBrake
        let tint = isHardBrake ? PulsePalette.coral : PulsePalette.amber
        let icon = isHardBrake ? "hand.raised.fill" : "arrow.turn.down.right"
        let modeTitle = isHardBrake ? "拦停下一步" : "插话纠偏"
        let trimmedMsg = pending.message.trimmingCharacters(in: .whitespacesAndNewlines)

        HStack(alignment: .center, spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(tint)

            Text("已排队（下次调工具时生效）：\(modeTitle)\(trimmedMsg.isEmpty ? "" : " · \(trimmedMsg)")")
                .font(NotchTypography.rowSecondary)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.bodyText)
                .lineLimit(2)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                store.clearHeadlessSteering(cwd: workspaceCwd, sessionId: resolvedSessionId)
            } label: {
                HStack(spacing: 3) {
                    if isBusy {
                        ProgressView()
                            .controlSize(.mini)
                            .scaleEffect(0.6)
                            .frame(width: 8, height: 8)
                    }
                    Text("取消排队")
                        .font(NotchTypography.microBadge)
                        .lineLimit(1)
                }
                .foregroundStyle(tint)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(tint.opacity(0.14))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .fixedSize()
            }
            .buttonStyle(TactileActionButtonStyle())
            .focusable(false)
            .focusEffectDisabled()
            .disabled(workspaceCwd.isEmpty || isBusy)
            .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
            .help("取消尚未注入模型的排队指令")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(tint.opacity(0.08))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(tint.opacity(0.22), lineWidth: 1)
        )
    }

    @ViewBuilder
    private func softSteeringInputRow(
        placeholder: String,
        collapseLabel: String,
        workspaceCwd: String,
        resolvedSessionId: String?,
        isBusy: Bool
    ) -> some View {
        let trimmedSteering = softSteeringText.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = !workspaceCwd.isEmpty && !trimmedSteering.isEmpty && !isBusy

        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                TextField(placeholder, text: $softSteeringText)
                    .textFieldStyle(.plain)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.primaryText)
                    .focused($focusedInlineField, equals: .softSteering)
                    .onSubmit {
                        guard canSend else { return }
                        store.enqueueHeadlessSteering(
                            cwd: workspaceCwd,
                            sessionId: resolvedSessionId,
                            mode: .softInject,
                            message: trimmedSteering
                        )
                        softSteeringText = ""
                        isEditingSoftSteering = false
                        isSteeringMenuExpanded = false
                    }
                    .onExitCommand {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            isEditingSoftSteering = false
                            isSteeringMenuExpanded = false
                            softSteeringText = ""
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.black.opacity(0.32))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(PulsePalette.hairline, lineWidth: 0.5)
                    )

                Button {
                    guard canSend else { return }
                    store.enqueueHeadlessSteering(
                        cwd: workspaceCwd,
                        sessionId: resolvedSessionId,
                        mode: .softInject,
                        message: trimmedSteering
                    )
                    softSteeringText = ""
                    isEditingSoftSteering = false
                    isSteeringMenuExpanded = false
                } label: {
                    Text("排队发送")
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.amber)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.amber.opacity(0.15))
                        )
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .disabled(!canSend)
                .opacity(canSend ? 1.0 : 0.45)

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isEditingSoftSteering = false
                        isSteeringMenuExpanded = false
                        softSteeringText = ""
                    }
                } label: {
                    Text(collapseLabel)
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 22)
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
            }

            Text("排队生效 · AI 下一次执行工具时插入这条要求，不会立刻打断当前步骤")
                .font(NotchTypography.rowSecondary)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private func hardBrakeConfirmationRow(
        workspaceCwd: String,
        resolvedSessionId: String?,
        isBusy: Bool
    ) -> some View {
        let confirmCopy = wave.isHeadlessOrchestrated
            ? "不会强杀当前命令，将在 AI 下一次调用工具时拦停并让它汇报现状（若后台任务卡死可稍后发评论返工）"
            : "不会强杀当前命令，将在 AI 下一次调用工具时拦停并让它汇报现状（若命令已卡死，请回原窗口中止）"

        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(PulsePalette.coral)
                    .padding(.top, 2)

                Text(confirmCopy)
                    .font(NotchTypography.rowSecondary)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.bodyText)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            HStack(spacing: 6) {
                Spacer(minLength: 0)

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isConfirmingHardBrake = false
                        isSteeringMenuExpanded = false
                    }
                } label: {
                    Text("取消")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 22)
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()

                Button {
                    guard !workspaceCwd.isEmpty, !isBusy else { return }
                    store.enqueueHeadlessSteering(
                        cwd: workspaceCwd,
                        sessionId: resolvedSessionId,
                        mode: .hardBrake,
                        message: "请立即停止当前方向的改动，切勿提交或推送，先汇报现状"
                    )
                    isConfirmingHardBrake = false
                    isSteeringMenuExpanded = false
                } label: {
                    Text("确认拦停下一步")
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.coral)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.coral.opacity(0.16))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .disabled(workspaceCwd.isEmpty || isBusy)
            }
        }
    }

    /// 已结束无头 Multica 波次的轻量状态行胶囊触发器（默认折叠态 0 额外垂直高度）。
    /// 当下方告警条或停机归因条已展示醒目的「发评论返工」按钮时，隐藏此处重复按钮。
    private var hasInlineAlertMulticaReworkCTA: Bool {
        if !unifiedRunningAlertEntries.isEmpty {
            return true
        }
        if !wave.isRunning,
           let attr = wave.stopAttribution,
           attr.isLlmFault,
           !attr.reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        return false
    }

    @ViewBuilder
    private var settledMulticaReworkInlineTrigger: some View {
        if Self.shouldShowSettledMulticaReworkTrigger(for: wave),
           (isEditingFollowUpComment || !hasInlineAlertMulticaReworkCTA),
           let issue = wave.multicaIssue {
            let trimmedIssueId = issue.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
            let workspaceCwd = steeringWorkspaceCwd
            let resolvedCwd = workspaceCwd.isEmpty ? nil : workspaceCwd
            let busyKey = resolvedCwd ?? trimmedIssueId
            let isBusy = store.headlessControlBusyCwds.contains(busyKey)

            SettledMulticaReworkInlineButton(
                isActive: isEditingFollowUpComment,
                isBusy: isBusy
            ) {
                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                    isEditingFollowUpComment.toggle()
                }
                if isEditingFollowUpComment {
                    focusedInlineField = .followUpComment
                }
            }
            .disabled(isBusy)
            .opacity(isBusy ? 0.5 : 1.0)
        }
    }

    private func openFollowUpComment(prefill: String? = nil) {
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            if let prefill {
                let trimmed = prefill.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    followUpCommentText = trimmed
                }
            }
            isEditingFollowUpComment = true
        }
        focusedInlineField = .followUpComment
    }

    @ViewBuilder
    private var headlessRunningControlStrip: some View {
        if wave.isRunning {
            let workspaceCwd = steeringWorkspaceCwd
            let resolvedSessionId = steeringSessionId
            let isBusy = !workspaceCwd.isEmpty && store.isSteeringBusy(cwd: workspaceCwd, sessionId: resolvedSessionId)

            if let pending = wave.pendingHeadlessSteering {
                pendingSteeringStrip(
                    pending: pending,
                    workspaceCwd: workspaceCwd,
                    resolvedSessionId: resolvedSessionId,
                    isBusy: isBusy
                )
            } else if (isEditingSoftSteering && wave.canSoftInjectSteering)
                        || (isConfirmingHardBrake && wave.canHardBrakeSteering) {
                VStack(alignment: .leading, spacing: 6) {
                    if isEditingSoftSteering && wave.canSoftInjectSteering {
                        softSteeringInputRow(
                            placeholder: "输入新要求，AI 下一次调用工具时自动插入...",
                            collapseLabel: "收起",
                            workspaceCwd: workspaceCwd,
                            resolvedSessionId: resolvedSessionId,
                            isBusy: isBusy
                        )
                    }
                    if isConfirmingHardBrake && wave.canHardBrakeSteering {
                        hardBrakeConfirmationRow(
                            workspaceCwd: workspaceCwd,
                            resolvedSessionId: resolvedSessionId,
                            isBusy: isBusy
                        )
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.04))
                )
            } else if isSteeringMenuExpanded && Self.shouldShowUnifiedLiveSteeringTriggers(for: wave) {
                HStack(spacing: 6) {
                    Text("任务干预")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()

                    if wave.canSoftInjectSteering {
                        SteeringMenuActionButton(
                            systemName: "arrow.turn.down.right",
                            title: "插话纠偏",
                            hoverForeground: PulsePalette.primaryText,
                            hoverFill: Color.white.opacity(0.11),
                            hoverBorder: Color.white.opacity(0.16),
                            helpText: steeringCapabilityNote ?? "输入新要求并排队，AI 下一次调用工具时自动插入（不打断当前步骤）"
                        ) {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                isEditingSoftSteering = true
                                isConfirmingHardBrake = false
                            }
                        }
                        .disabled(workspaceCwd.isEmpty || isBusy)
                        .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                    }

                    if wave.canHardBrakeSteering {
                        let hardBrakeHelp = (!wave.canSoftInjectSteering ? steeringCapabilityNote : nil)
                            ?? "不强杀进程；AI 下一次调用工具时立即拦停并要求汇报现状"
                        SteeringMenuActionButton(
                            systemName: "hand.raised",
                            title: "暂停下一步",
                            hoverForeground: PulsePalette.coral,
                            hoverFill: PulsePalette.coral.opacity(0.12),
                            hoverBorder: PulsePalette.coral.opacity(0.24),
                            helpText: hardBrakeHelp
                        ) {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                isConfirmingHardBrake = true
                                isEditingSoftSteering = false
                            }
                        }
                        .disabled(workspaceCwd.isEmpty || isBusy)
                        .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                    }

                    Spacer(minLength: 0)

                    SteeringMenuDismissButton {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            isSteeringMenuExpanded = false
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.035))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(PulsePalette.hairline, lineWidth: 0.5)
                )
                .transition(.opacity)
            }
        }
    }

    @ViewBuilder
    private var headlessSettledCommentStrip: some View {
        if Self.shouldShowSettledMulticaReworkTrigger(for: wave),
           isEditingFollowUpComment,
           let issue = wave.multicaIssue {
            let trimmedIssueId = issue.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
            let workspaceCwd = steeringWorkspaceCwd
            let resolvedCwd = workspaceCwd.isEmpty ? nil : workspaceCwd
            let busyKey = resolvedCwd ?? trimmedIssueId
            let isBusy = store.headlessControlBusyCwds.contains(busyKey)
            let trimmedComment = followUpCommentText.trimmingCharacters(in: .whitespacesAndNewlines)
            let canPost = !trimmedComment.isEmpty && !isBusy

            let issueId: String? = {
                let ident = issue.identifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return ident.isEmpty ? nil : ident
            }()

            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 4) {
                    Image(systemName: "exclamationmark.bubble")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.amber)

                    Text("发送后将公开发表到 \(issueId ?? "Multica") 评论区并触发 AI 重跑")
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.amber)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                HStack(spacing: 5) {
                    TextField("输入返工说明，将作为公开评论发表并触发重跑", text: $followUpCommentText)
                        .textFieldStyle(.plain)
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.primaryText)
                        .focused($focusedInlineField, equals: .followUpComment)
                        .onSubmit {
                            guard canPost else { return }
                            store.postOrchestratorComment(
                                provider: "multica",
                                issueId: trimmedIssueId,
                                cwd: resolvedCwd,
                                content: trimmedComment
                            )
                            followUpCommentText = ""
                            isEditingFollowUpComment = false
                        }
                        .onExitCommand {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                isEditingFollowUpComment = false
                                followUpCommentText = ""
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .frame(maxWidth: .infinity)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.black.opacity(0.32))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(PulsePalette.hairline, lineWidth: 0.5)
                        )

                    Button {
                        guard canPost else { return }
                        store.postOrchestratorComment(
                            provider: "multica",
                            issueId: trimmedIssueId,
                            cwd: resolvedCwd,
                            content: trimmedComment
                        )
                        followUpCommentText = ""
                        isEditingFollowUpComment = false
                    } label: {
                        Text("发送评论")
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.15))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(!canPost)
                    .opacity(canPost ? 1.0 : 0.45)

                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            isEditingFollowUpComment = false
                            followUpCommentText = ""
                        }
                    } label: {
                        Text("取消")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(0.04))
            )
        }
    }

    // MARK: - ②.5 运行中进度广播（v1.0）

    @ViewBuilder
    private var progressNoteBlock: some View {
        if wave.isRunning,
           let rawNote = wave.liveProgressNote?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawNote.isEmpty {
            let canExpand = rawNote.count > 70
            let content = Text(rawNote)
                .font(NotchTypography.rowPrimaryRegular)
                .foregroundStyle(Color.white.opacity(0.80))
                .lineSpacing(2)
                .lineLimit(isProgressExpanded ? nil : 2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 10)
                .padding(.vertical, 2)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.45))
                        .frame(width: 2)
                        .padding(.vertical, 3)
                }

            if canExpand {
                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                        isProgressExpanded.toggle()
                    }
                } label: {
                    content
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help(isProgressExpanded ? "收起完整进度说明" : "点击展开完整进度说明")
            } else {
                content
            }
        }
    }

    // MARK: - ③ 内嵌告警条（红/琥珀左竖线 + 一句具体原因 + 可选复制纠偏指令）
    //
    // v0.8：不再在「最近任务」列表上方独立渲染一块占满屏幕的干预大卡。
    // 告警就贴在焦点卡内部，紧凑到只占一行高；没有告警时零占位。

    @ViewBuilder
    private var fallbackFinishedAlertStrip: some View {
        if !wave.isRunning,
           wave.deliveryReceipt == nil,
           !(wave.stopAttribution?.isLlmFault == true),
           let reason = alertReason {
            let useMulticaRework = Self.shouldShowSettledMulticaReworkTrigger(for: wave)
            CompactAlertStrip(
                reason: reason,
                isCritical: alertIsCritical,
                steeringPrompt: useMulticaRework ? nil : steeringPromptText,
                onCopy: { prompt in
                    store.copyToClipboard(prompt, toast: "纠偏指令已复制 ✓")
                    Self.recordCopySteering(
                        for: wave,
                        in: store,
                        workspaceCwd: owningWorkspace?.cwd,
                        workspaceProjectName: owningWorkspace?.projectName,
                        prompt: prompt
                    )
                },
                actionLabel: useMulticaRework ? "发评论返工" : nil,
                actionIcon: useMulticaRework ? "arrow.uturn.forward" : "arrow.up.forward.app",
                actionHelp: useMulticaRework ? "展开评论框，发送后将公开发表到 Multica Issue 并唤醒 AI 重跑" : nil,
                onAction: useMulticaRework
                    ? { openFollowUpComment(prefill: steeringPromptText ?? reason) }
                    : nil
            )
        }
    }

    // MARK: - ⑤ 实时沉淀微条（v2：低打扰 1 行建议 + 记为门禁/规范 & 不用）

    static func rollbackReason(for wave: WorkWave) -> String? {
        let nonEmpty: (String?) -> String? = { raw in
            guard let raw else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }

        if let receipt = wave.deliveryReceipt,
           receipt.isFailingExit || receipt.isSandboxBlocked {
            if let summary = nonEmpty(receipt.summary) {
                return summary
            }
            if receipt.isSandboxBlocked, let blockedCommand = nonEmpty(receipt.sandboxBlockedCommand) {
                return "沙箱拦截命令：\(blockedCommand)"
            }
        }

        if let silentRisk = wave.silentRisk,
           silentRisk.hasSubstantiveRisk || silentRisk.hasFindings {
            if let summary = nonEmpty(silentRisk.summary) {
                return summary
            }
            if let finding = silentRisk.substantiveFindings.first ?? silentRisk.findings.first {
                if let label = nonEmpty(finding.label), let detail = nonEmpty(finding.detail) {
                    return "\(label)：\(detail)"
                }
                if let detail = nonEmpty(finding.detail) {
                    return detail
                }
                if let label = nonEmpty(finding.label) {
                    return label
                }
            }
        }

        if let receipt = wave.deliveryReceipt,
           receipt.isUnverifiedMutation || receipt.hasUncoveredStacks || (receipt.policyViolationCount ?? 0) > 0 {
            if let summary = nonEmpty(receipt.summary) {
                return summary
            }
            if let stacks = receipt.uncoveredStacks?.filter({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
               !stacks.isEmpty {
                return "存在未验证技术栈：\(stacks.joined(separator: "、"))"
            }
        }

        if let violationReason = wave.policyViolations?.compactMap({ nonEmpty($0.reason) }).first {
            return violationReason
        }

        if let guardrailReason = nonEmpty(wave.activeGuardrail?.reason) {
            return guardrailReason
        }

        return nil
    }

    static func recordCopySteering(
        for wave: WorkWave,
        in store: PulseStore,
        workspaceCwd: String? = nil,
        workspaceProjectName: String? = nil,
        prompt: String
    ) {
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrompt.isEmpty else { return }

        let owner = store.workspaces.first(where: { $0.waves.contains(where: { $0.id == wave.id }) })
            ?? store.selectedWorkspace
        let resolvedCwd: String? = {
            if let cwd = workspaceCwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
                return cwd
            }
            if let cwd = owner?.cwd.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
                return cwd
            }
            return nil
        }()
        let resolvedProjectName: String? = {
            if let name = workspaceProjectName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                return name
            }
            if let name = owner?.projectName.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                return name
            }
            return nil
        }()
        let agent = wave.orchestratorAgentType
            ?? wave.agentTypes.first
            ?? wave.workers.first?.agentType
            ?? "unknown"
        let trimmedTitle = wave.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = trimmedTitle.isEmpty ? "复制纠偏指令" : trimmedTitle
        let trimmedSessionId = wave.primarySessionId.trimmingCharacters(in: .whitespacesAndNewlines)

        store.recordLiveCorrection(
            kind: "copy_steering",
            agent: agent,
            cwd: resolvedCwd,
            projectName: resolvedProjectName,
            title: title,
            detail: nil,
            command: nil,
            reason: trimmedPrompt,
            sessionId: trimmedSessionId.isEmpty ? nil : trimmedSessionId
        )
    }

    static func liveDistillPrompt(
        for wave: WorkWave,
        in store: PulseStore,
        isFocusCard: Bool = false
    ) -> LiveDistillPrompt? {
        guard store.distillPolicy.liveStripEnabled else { return nil }
        guard resolveStatusKind(for: wave) != .waitingUser else { return nil }
        let workspace = store.workspaces.first(where: { $0.waves.contains(where: { $0.id == wave.id }) })
            ?? store.selectedWorkspace
        guard let workspace else { return nil }
        if !workspace.waves.isEmpty {
            let latestWaveId = workspace.waves.first(where: \.isRunning)?.id ?? workspace.waves.first?.id
            guard latestWaveId == wave.id else { return nil }
        }
        if hasApprovalBlock(for: wave, in: store, workspace: workspace, isFocusCard: isFocusCard) {
            return nil
        }
        return store.liveDistillPrompt(forWorkspace: workspace)
    }

    private static func hasApprovalBlock(
        for wave: WorkWave,
        in store: PulseStore,
        workspace: WorkspaceSummary,
        isFocusCard: Bool
    ) -> Bool {
        let alive = store.pendingInteractions.filter { !$0.isExpired() }
        guard !alive.isEmpty else { return false }
        let waveSessionIds = Set(([wave.primarySessionId] + wave.workers.map(\.sessionId)).filter { !$0.isEmpty })
        if alive.contains(where: { !$0.sessionId.isEmpty && waveSessionIds.contains($0.sessionId) }) {
            return true
        }
        let workspaceMatches: (InteractionRequest) -> Bool = { request in
            if !request.cwd.isEmpty, request.cwd == workspace.cwd {
                return true
            }
            let project = request.displayProjectName
            if !project.isEmpty, project == workspace.projectName {
                return true
            }
            if request.cwd.isEmpty,
               request.sessionId.isEmpty,
               request.agentType.lowercased() == "antigravity",
               workspace.agentTypes.contains(where: { $0.lowercased() == "antigravity" }) {
                return true
            }
            return false
        }
        if alive.contains(where: { $0.brief?.riskLevel == .high && workspaceMatches($0) }) {
            return true
        }
        guard wave.isRunning || isFocusCard else { return false }
        return alive.contains { request in
            guard request.sessionId.isEmpty else { return false }
            return workspaceMatches(request)
        }
    }

    @ViewBuilder
    private var flightPeerConflictStrip: some View {
        if let conflict = store.pendingFlightPeerConflict,
           matchesPendingPeerConflict(conflict) {
            let previewPaths = Array(conflict.peerConflictPaths.prefix(4))
            let totalConflicts = conflict.peerConflictPaths.count

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.amber)

                    Text("检测到另一个活跃任务正在修改 \(totalConflicts) 个重叠文件")
                        .font(NotchTypography.rowSecondaryStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !previewPaths.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(previewPaths, id: \.self) { path in
                            Text("· \(path)")
                                .font(NotchTypography.rowSecondaryMono)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        if totalConflicts > previewPaths.count {
                            Text("等 \(totalConflicts) 个文件")
                                .font(NotchTypography.rowSecondary)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                        }
                    }
                }

                HStack(spacing: 6) {
                    if !conflict.safeRollbackPaths.isEmpty {
                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                store.confirmSafeExclusiveRollback()
                            }
                        } label: {
                            Text("仅回滚本任务独占文件（\(conflict.safeRollbackPaths.count) 个）")
                                .font(NotchTypography.microBadge)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.amber)
                                .padding(.horizontal, 8)
                                .frame(height: 22)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(PulsePalette.amber.opacity(0.15))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.dismissPendingFlightPeerConflict()
                        }
                    } label: {
                        Text("取消")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.06))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()

                    Spacer(minLength: 0)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.08))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(PulsePalette.amber.opacity(0.28), lineWidth: 0.5)
            )
            .transition(.opacity)
        }
    }

    private func matchesPendingPeerConflict(_ conflict: PendingFlightPeerConflict) -> Bool {
        if let conflictWaveId = conflict.waveId, !conflictWaveId.isEmpty {
            return conflictWaveId == wave.id
        }
        let workspaceCwd = steeringWorkspaceCwd
        if !workspaceCwd.isEmpty && !conflict.repoRoot.isEmpty {
            let normalizedWorkspace = PulseStore.normalizedCheckpointCwd(workspaceCwd)
            let normalizedConflict = PulseStore.normalizedCheckpointCwd(conflict.repoRoot)
            if normalizedWorkspace == normalizedConflict || workspaceCwd == conflict.repoRoot {
                return isFocusCard
            }
            return false
        }
        return isFocusCard
    }

    @ViewBuilder
    private var immuneReadyHintStrip: some View {
        let readyCount = store.immuneReadyCount
        let hasHigherSeverityPanel = alertReason != nil
            || wave.deliveryReceipt?.isFailingExit == true
            || wave.deliveryReceipt?.isSandboxBlocked == true
            || wave.silentRisk?.hasHighRisk == true
            || !(wave.policyViolations ?? []).isEmpty
            || isShowingSessionHygieneRolloverStrip
            || store.pendingFlightPeerConflict.map(matchesPendingPeerConflict) == true
            || Self.liveDistillPrompt(for: wave, in: store, isFocusCard: isFocusCard) != nil

        if !wave.isRunning,
           isFocusCard,
           readyCount > 0,
           !store.isJitTriggerSnoozed(.immuneReady),
           !hasHigherSeverityPanel {
            HStack(alignment: .center, spacing: 6) {
                Button {
                    store.requestOpenSettings(
                        tab: .rulesAndAudit,
                        rulesSubtab: .vigilPreGate,
                        scrollTargetId: "vigil-immune-graduation-section"
                    )
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "checkmark.shield")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(PulsePalette.sky)

                        Text("有 \(readyCount) 条保护规则已观察达标，可开启自动拦截 → 查看")
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        store.dismissJitTrigger(.immuneReady)
                    }
                } label: {
                    Text("×")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 20)
                        .background(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(Color.white.opacity(0.055))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .help("7 天内不再提示")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(0.03))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(PulsePalette.sky.opacity(0.18), lineWidth: 0.5)
            )
            .transition(.opacity)
        }
    }

    @ViewBuilder
    private var liveDistillStrip: some View {
        if let prompt = Self.liveDistillPrompt(for: wave, in: store, isFocusCard: isFocusCard) {
            let isL3 = prompt.targetLayer == "L3"
            let accentTint = isL3 ? PulsePalette.amber : PulsePalette.sky
            let rawDraftTitle = prompt.draftTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawHeadline = prompt.headline.trimmingCharacters(in: .whitespacesAndNewlines)
            let displayTitle = (rawDraftTitle?.isEmpty == false ? rawDraftTitle! : rawHeadline)
            let stripTitle = displayTitle.isEmpty ? "沉淀建议 · 发现可复用规则" : "沉淀建议 · \(displayTitle)"
            let actionLabel = prompt.actionLabel.trimmingCharacters(in: .whitespacesAndNewlines)
            let helpDetail: String = {
                var lines = [stripTitle]
                if !rawHeadline.isEmpty, rawHeadline != displayTitle {
                    lines.append(rawHeadline)
                }
                if !actionLabel.isEmpty {
                    lines.append(actionLabel)
                }
                return lines.joined(separator: "\n")
            }()
            let promoteTitle = isL3 ? "记为门禁" : "记为规范"
            let promoteHelp = isL3
                ? "直接沉淀为 L3 拦截门禁，后续命中高危模式将自动拦截"
                : "沉淀为 L1/L2 可复用规范，写入项目经验资产库"

            HStack(alignment: .center, spacing: 8) {
                HStack(alignment: .center, spacing: 5) {
                    Image(systemName: "square.stack.3d.up")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(accentTint.opacity(0.92))

                    Text(stripTitle)
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(helpDetail)

                HStack(alignment: .center, spacing: 6) {
                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.respondToLiveDistillPrompt(
                                promptId: prompt.promptId,
                                action: "promote"
                            )
                        }
                    } label: {
                        Text(promoteTitle)
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                            .foregroundStyle(accentTint)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(accentTint.opacity(0.14))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(promoteHelp)

                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.respondToLiveDistillPrompt(
                                promptId: prompt.promptId,
                                action: "dismiss",
                                dismissReason: .oneOff
                            )
                        }
                    } label: {
                        Text("不用")
                            .font(NotchTypography.microBadgeMedium)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.055))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("本次不用，不再提示这条建议")
                }
                .fixedSize()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(0.03))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(accentTint.opacity(0.18), lineWidth: 0.5)
            )
            .transition(.opacity)
        }
    }
}

private struct TactileActionButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect((configuration.isPressed && !reduceMotion) ? 0.96 : 1.0)
            .opacity(configuration.isPressed ? 0.82 : 1.0)
            .animation(reduceMotion ? nil : NotchMotion.press, value: configuration.isPressed)
    }
}

/// 状态行固定尺寸无位移 `↗` 跳转按钮：平时透明无框，悬停平滑显出柔和圆角底纹（零宽度跳动）。
private struct JumpToHostInlineButton: View {
    var helpText: String = "点击切换到对应的 Agent 宿主窗口面板"
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.up.right")
                .font(.system(size: 10, weight: isHovered ? .semibold : .medium))
                .foregroundStyle(
                    isHovered ? Color.white.opacity(0.90) : Color.white.opacity(0.46)
                )
                .frame(width: 22, height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.10 : 0.0))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(Color.white.opacity(isHovered ? 0.14 : 0.0), lineWidth: 0.5)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
            if hovering {
                NSCursor.pointingHand.set()
            } else {
                NSCursor.arrow.set()
            }
        }
        .onDisappear {
            if isHovered {
                isHovered = false
                NSCursor.arrow.set()
            }
        }
        .help(helpText)
        .accessibilityLabel(helpText)
    }
}

/// 状态行右侧克制中性图标按钮（与顶栏 `HeaderCollapseIconButton` 质感对齐，固定 `22 × 20pt`）。
private struct SubtleHeaderIconButton: View {
    let systemName: String
    var isActive: Bool = false
    var isBusy: Bool = false
    let helpText: String
    let accessibilityLabel: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        let highlighted = isActive || isHovered
        Button(action: action) {
            Group {
                if isBusy {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.6)
                } else {
                    Image(systemName: systemName)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(highlighted ? PulsePalette.primaryText : PulsePalette.secondaryText)
                }
            }
            .frame(width: 22, height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(highlighted ? 0.11 : 0.05))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(Color.white.opacity(highlighted ? 0.16 : 0.10), lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help(helpText)
        .accessibilityLabel(accessibilityLabel)
    }
}

/// 展开后的横向任务干预条内操作按钮：默认中性灰阶，悬停显露目标强调色。
private struct SteeringMenuActionButton: View {
    let systemName: String
    let title: String
    let hoverForeground: Color
    let hoverFill: Color
    let hoverBorder: Color
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: systemName)
                    .font(.system(size: 9, weight: .semibold))
                Text(title)
                    .font(NotchTypography.microBadgeMedium)
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? hoverForeground : PulsePalette.secondaryText)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isHovered ? hoverFill : Color.white.opacity(0.055))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(isHovered ? hoverBorder : Color.clear, lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help(helpText)
    }
}

private struct SteeringMenuDismissButton: View {
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(isHovered ? PulsePalette.secondaryText : PulsePalette.metaText)
                .frame(width: 22, height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.08 : 0.0))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help("收起")
        .accessibilityLabel("收起任务干预")
    }
}

/// 已结束无头 Multica 波次的中性圆角幽灵按钮：仅评论框展开时微带柔和琥珀激活态。
private struct SettledMulticaReworkInlineButton: View {
    let isActive: Bool
    let isBusy: Bool
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                if isBusy {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.6)
                        .frame(width: 8, height: 8)
                } else {
                    Image(systemName: "arrow.uturn.forward")
                        .font(.system(size: 9, weight: .semibold))
                }
                Text("发评论返工")
                    .font(NotchTypography.microBadge)
                    .lineLimit(1)
            }
            .foregroundStyle(
                isActive
                    ? PulsePalette.amber.opacity(0.92)
                    : (isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
            )
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isActive ? 0.11 : (isHovered ? 0.095 : 0.055)))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(
                        isActive
                            ? PulsePalette.amber.opacity(0.24)
                            : Color.white.opacity(isHovered ? 0.16 : 0.11),
                        lineWidth: 0.5
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help("展开评论框，发送后将公开发表到 Multica Issue 并唤醒 AI 重跑")
    }
}

/// 会话临时文件清理按钮：极简图标 + 数字角标，无厚边框长条。
private struct SessionTempTrashButton: View {
    let count: Int
    let compact: Bool
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 2) {
                Image(systemName: "trash")
                    .font(.system(size: 9, weight: .medium))
                Text("\(count)")
                    .font(NotchTypography.microBadgeMonoStrong)
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
            .padding(.horizontal, 6)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.10 : (compact ? 0.0 : 0.04)))
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help(helpText)
    }
}

private struct HygieneMicroActionButton: View {
    let icon: String
    let title: String
    let foreground: Color
    let fill: Color
    let hoverFill: Color
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 3) {
                Image(systemName: icon)
                    .font(.system(size: 9, weight: .semibold))
                Text(title)
                    .font(NotchTypography.microBadgeMedium)
                    .lineLimit(1)
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isHovered ? hoverFill : fill)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help(helpText)
    }
}

private struct HygieneMicroIconButton: View {
    let systemName: String
    let size: CGFloat
    let tint: Color
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : tint)
                .frame(width: size, height: size)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(isHovered ? 0.09 : 0.0))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .help(helpText)
    }
}

/// 统一无边框裸 3D 手办按钮（方案 C 56pt / 方案 A 50pt 共用）：点击直接触发 AI 解读，不可解读时可爱微弹并提示。
private struct InteractiveMascotNarrateButton: View {
    let agentType: String
    let isProcessing: Bool
    var isRunning: Bool = false
    var isVisible: Bool = true
    let size: CGFloat
    let canDiagnose: Bool
    let isInterpreted: Bool
    let isDiagnosing: Bool
    let onTriggerDiagnosis: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible
    @State private var isHovered = false
    @State private var bounceScale: CGFloat = 1.0
    @State private var showUnavailableTapHint = false
    @State private var unavailableHintTask: Task<Void, Never>?

    private var hintSpec: (icon: String?, text: String)? {
        if isDiagnosing {
            return ("doc.text.magnifyingglass", "解读中…")
        }
        if showUnavailableTapHint {
            return (nil, "暂无动作可解读")
        }
        if isHovered {
            if canDiagnose {
                return ("doc.text.magnifyingglass", isInterpreted ? "重新解读" : (isRunning ? "解读态势" : "点我解读"))
            }
            return (nil, "等待首个动作")
        }
        return nil
    }

    private var hintColor: Color {
        if isDiagnosing {
            return PulsePalette.sky.opacity(0.92)
        }
        if showUnavailableTapHint {
            return PulsePalette.warn.opacity(0.92)
        }
        if canDiagnose {
            return Color.white.opacity(0.80)
        }
        return PulsePalette.metaText
    }

    private var helpText: String {
        if canDiagnose && isRunning {
            return isInterpreted
                ? "点击 AI 图标重新解读当前态势与卡点（右键回原窗口）"
                : "点击 AI 图标实时解读当前态势与卡点（直连外部模型，不产生新任务；右键回原窗口）"
        }
        if canDiagnose {
            return isInterpreted
                ? "点击 AI 图标重新生成验收解读与风险点（右键回原窗口）"
                : "点击 AI 图标按需生成验收解读与风险点（右键回原窗口）"
        }
        return "产生工具动作后即可随时点击 AI 图标触发 AI 解读（右键回原窗口）"
    }

    var body: some View {
        Button {
            guard !isDiagnosing else { return }
            if canDiagnose {
                onTriggerDiagnosis()
            } else {
                playUnavailableFeedback()
            }
        } label: {
            AgentLogoView(
                agentType: agentType,
                isProcessing: isProcessing,
                size: size,
                isVisible: isVisible && drawerVisible
            )
                .frame(width: size, height: size, alignment: .center)
                .scaleEffect(bounceScale)
                .overlay(alignment: .bottom) {
                    if let hintSpec {
                        HStack(spacing: 2) {
                            if let icon = hintSpec.icon {
                                Image(systemName: icon)
                                    .font(.system(size: 9, weight: .semibold))
                            }
                            Text(hintSpec.text)
                                .font(NotchTypography.microBadgeMedium)
                                .lineLimit(1)
                        }
                        .foregroundStyle(hintColor)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.elevatedSurface.opacity(0.92))
                        )
                        .offset(y: 6)
                        .transition(.opacity)
                        .allowsHitTesting(false)
                    }
                }
                .frame(width: size + 4, height: size)
                .contentShape(Rectangle())
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
            if hovering {
                NSCursor.pointingHand.set()
            } else {
                NSCursor.arrow.set()
            }
        }
        .onDisappear {
            unavailableHintTask?.cancel()
            unavailableHintTask = nil
            if isHovered {
                isHovered = false
                NSCursor.arrow.set()
            }
        }
        .help(helpText)
    }

    private func playUnavailableFeedback() {
        if !reduceMotion {
            withAnimation(NotchMotion.press) {
                bounceScale = 1.04
            }
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(150))
                withAnimation(NotchMotion.stateChange) {
                    bounceScale = 1.0
                }
            }
        }
        withAnimation(reduceMotion ? nil : NotchMotion.hover) {
            showUnavailableTapHint = true
        }
        unavailableHintTask?.cancel()
        unavailableHintTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                showUnavailableTapHint = false
            }
        }
    }
}
