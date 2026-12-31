import SwiftUI
import Foundation
import AppKit
import UniformTypeIdentifiers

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
    /// 顶部外部任务条正在展示的任务编号与标题，用于卡片内去重（避免重复渲染编号/标题/外跳图标）。
    var externalTaskBannerIdentifier: String? = nil
    var externalTaskBannerTitle: String? = nil
    /// 顶部已挂出外部任务无框子单切换条（标题归入卡片头部，同时隐藏本地 IDE 跳转按钮）。
    var hasExternalTaskRequirementRail: Bool = false
    /// 由 `ExpandedDrawerView` 按稳定槽位托管的 Scheme A 检查面板绑定；未传入时退回卡片本地 `@State`。
    var externalActiveSchemeAPanel: Binding<SchemeAInspectorPanel?>? = nil

    /// 已结束卡片执行步骤默认收起，需用户手动点击展开。
    @State private var timelineExpanded = false
    /// 代码改动折叠态：默认收起，需用户手动点击展开。
    @State private var codeChangesOverride: Bool?
    /// 焦点卡点了「展开其余 M 个文件」之后：展示到 8 个上限。
    @State private var codeChangesShowAll = false
    /// 子任务折叠态：默认收起，需用户手动点击展开。
    @State private var subtasksExpandedOverride: Bool?
    /// 长进度广播全文展开态（> 36 字或含换行时点击切换）。
    @State private var isProgressExpanded = false
    /// 排队中无窗托管纠偏指令展开态。
    @State private var isQueuedSteeringExpanded = false
    /// 结构化任务清单展开覆盖态（默认折叠，点击展开）。
    @State private var planStepsExpandedOverride: Bool? = nil
    /// 当前选中展开内联 Git Diff 的文件路径。
    @State private var selectedDiffPath: String?
    private enum InlineInputField: Hashable {
        case softSteering
        case followUpComment
        case btwQuestion
    }

    private enum WorktreeConfirmMode {
        case mergeBack
        case remove
    }

    /// Phase 5 (S4): 无窗托管运行中实时纠偏 / 急停确认 / 结束态评论重跑内联状态。
    @State private var isSteeringMenuExpanded = false
    @State private var isEditingSoftSteering = false
    @State private var softSteeringText = ""
    @State private var softSteeringAttachments: [CommentImageAttachment] = []
    @State private var isConfirmingHardBrake = false
    @State private var isEditingFollowUpComment = false
    @State private var followUpCommentText = ""
    @State private var followUpCommentAttachments: [CommentImageAttachment] = []
    @State private var inlinePasteKeyMonitor: Any? = nil
    @State private var isBtwModeActive = false
    @State private var btwQuestionText = ""
    @State private var isStandaloneBtwComposerOpen = false
    @State private var worktreeConfirmMode: WorktreeConfirmMode? = nil
    @State private var deleteBranchOnRemove = true
    /// Session Hygiene 依据抽屉卡片内轻量展开态（按 traceId 或 sessionId 索引）。
    @State private var expandedHygieneEvidenceKey: String? = nil
    /// 方案 C：卡片内原地切换因果拓扑切面（0 额外弹窗）。
    @State private var isShowingTopologyDrilldown = false
    @State private var topologyFocusNodeId: String? = nil
    /// Scheme A 12 列遥测瓦片当前展开的内联检查面板（plan / steps / files）。
    @State private var activeSchemeAPanel: SchemeAInspectorPanel? = nil
    /// 阅读类确认浮层状态（通知 PulseStore 暂停悬停自动收起）。
    @State private var isConfirmingRollbackOverlay = false
    @State private var isConfirmingFileRollbackOverlay = false
    @FocusState private var focusedInlineField: InlineInputField?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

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
        let hasActiveRedStalledGuardrail = wave.activeGuardrail?.code == "stalled"
            && wave.activeGuardrail?.isRed == true
            && (wave.endedAt == nil || hasHardStalledState)
        if wave.isRunning {
            if hasHardStalledState && (wave.deliveryReceipt == nil || hasActiveRedStalledGuardrail) { return .stalled }
            if states.contains(.aborted) { return .aborted }
            if states.contains(.waitingUser) { return .waitingUser }
            if states.contains(.executingTool) { return .executingTool }
            if states.contains(.compacting) { return .compacting }
            if states.contains(.thinking) { return .thinking }
            if wave.workers.contains(where: \.isSoftSlow) { return .executingTool }
            return .running
        }
        if hasHardStalledState && (wave.deliveryReceipt == nil || hasActiveRedStalledGuardrail) { return .stalled }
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

    @ViewBuilder
    private var statusIndicatorGlyph: some View {
        switch statusKind {
        case .verifiedPass, .done:
            Image(systemName: "checkmark")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(statusTint)
        case .stalled, .failingLoop, .failingExit, .llmStopError:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(statusTint)
        case .thinking:
            VigilBrainIcon(size: 13, color: statusTint)
        case .executingTool:
            VigilBashIcon(size: 13, color: statusTint)
        case .compacting, .running,
             .waitingUser, .sandboxBlocked, .unverifiedMutation, .llmSilentStop, .aborted:
            Circle()
                .fill(statusTint)
                .frame(width: 6, height: 6)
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

    private var effectiveExternalTaskContext: ExternalTaskContext? {
        wave.externalTask ?? owningWorkspace?.externalTaskRequirement
    }

    private var externalTaskProviderName: String {
        if let task = effectiveExternalTaskContext {
            return task.displayProviderName
        }
        if let wsProvider = owningWorkspace?.externalTaskProvider {
            return ExternalTaskContext(issueId: "", provider: wsProvider).displayProviderName
        }
        return "外部任务"
    }

    private var resolvedExternalTaskProviderId: String {
        effectiveExternalTaskContext?.resolvedProvider
            ?? owningWorkspace?.externalTaskProvider
            ?? "external"
    }

    private var externalTaskTitle: String? {
        guard let raw = wave.externalTask?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var primaryHeadlineText: String? {
        externalTaskTitle ?? promptText
    }

    /// 统一卡片头部排版：无论普通会话还是无头外部任务卡，一律不渲染 14.5pt 双行大字报标题，
    /// 外部任务归属通过顶部子单切换条或在「全部」多卡视图下以 11pt 单行上下文标签轻量提示。
    static func resolveHeaderHeadline(
        for wave: WorkWave,
        bannerTitle: String?
    ) -> String? {
        nil
    }

    /// 清理外部任务短标题：去掉冗余前缀（「执行：/研发：/处理：」）与尾部括号内的长仓库名，
    /// 仅用于多卡「全部」视图下的 11pt 单行归属提示。
    static func cleanedExternalTaskShortTitle(_ rawTitle: String) -> String {
        var text = singleLinePrompt(rawTitle)
        for prefix in ["执行：", "执行:", "研发：", "研发:", "处理：", "处理:"] {
            if text.hasPrefix(prefix) {
                text = String(text.dropFirst(prefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        if let parenIdx = text.firstIndex(where: { $0 == "(" || $0 == "（" }) {
            let head = text[..<parenIdx].trimmingCharacters(in: .whitespacesAndNewlines)
            if !head.isEmpty {
                text = head
            }
        }
        return text
    }

    /// 仅当顶部横幅未展示当前外部子单（「全部」多卡视图等）时，返回一行克制的归属提示；
    /// 顶部已选中对应子单或标题重复时返回 nil，避免同一信息在卡片内二次复读。
    static func resolveCompactExternalTaskContextLine(
        for wave: WorkWave,
        bannerIdentifier: String?,
        bannerTitle: String?
    ) -> String? {
        guard let task = wave.externalTask else { return nil }
        let identifier = task.identifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let bannerId = bannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bannerId.isEmpty,
           !identifier.isEmpty,
           identifier.caseInsensitiveCompare(bannerId) == .orderedSame {
            return nil
        }
        if shouldHideHeadlineAsDuplicate(headlineText: task.title, bannerTitle: bannerTitle) {
            return nil
        }
        let cleanedTitle = task.title.map(cleanedExternalTaskShortTitle) ?? ""
        if identifier.isEmpty && cleanedTitle.isEmpty { return nil }
        if cleanedTitle.isEmpty { return identifier }
        if identifier.isEmpty { return cleanedTitle }
        return "\(identifier) · \(cleanedTitle)"
    }

    private func externalTaskTriggerLine(task: ExternalTaskContext, issueTitle: String) -> String? {
        guard let prompt = promptText,
              !prompt.isEmpty,
              !isDuplicateText(prompt, of: issueTitle),
              prompt != "处理新指派 Issue 任务" else {
            return nil
        }
        if prompt.hasPrefix("唤醒：") || prompt.hasPrefix("评论：") || prompt.hasPrefix("指派：") {
            return prompt
        }
        if let label = task.triggerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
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

    /// 波次已确定性收口完成（非运行态，且既非卡住/中断，也非失败循环/异常结束）。
    /// 「✓ 本轮已完成」或「✓ 已实测通过」卡片绝不可再挂载工作区级或残留的运行期无响应/待确认告警。
    static func isSettledCompletedWave(_ wave: WorkWave, kind: WaveStatusKind? = nil) -> Bool {
        guard !wave.isRunning else { return false }
        let resolved = kind ?? resolveStatusKind(for: wave)
        return resolved == .done || resolved == .verifiedPass
    }

    static func isRuntimeStallOrWaitingText(_ text: String?) -> Bool {
        guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else { return false }
        return trimmed.contains("长时间无响应") || trimmed.contains("等待你确认操作")
    }

    private var alertBannerText: String? {
        let resolvedKind = statusKind
        guard !Self.isSettledCompletedWave(wave, kind: resolvedKind) else { return nil }
        if let own = readableWaveText(wave.activeAlertBanner ?? "") {
            if !wave.isRunning && resolvedKind != .stalled && Self.isRuntimeStallOrWaitingText(own) {
                return nil
            }
            return own
        }
        guard wave.isRunning else { return nil }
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

    /// 干预建议：仅运行中波次才允许回落继承工作区级建议；已完成卡片一律屏蔽运行期卡死建议。
    private var guidance: SteeringGuidance? {
        let resolvedKind = statusKind
        guard !Self.isSettledCompletedWave(wave, kind: resolvedKind) else { return nil }
        if let own = wave.steeringGuidance {
            if !wave.isRunning && resolvedKind != .stalled && Self.isRuntimeStallOrWaitingText(own.headline) {
                return nil
            }
            return own
        }
        guard wave.isRunning else { return nil }
        return guidanceFallback
    }

    /// 真正可复制的那条纠偏指令（空白字符串一律当作没有）。
    private var steeringPromptText: String? {
        guard let prompt = guidance?.steeringPrompt?
            .trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty else { return nil }
        return prompt
    }

    /// 内嵌告警条的一句话具体原因；健康或已确定性收口完成卡片返回 nil（零占位）。
    private var alertReason: String? {
        let resolvedKind = statusKind
        guard !Self.isSettledCompletedWave(wave, kind: resolvedKind) else { return nil }
        if let banner = alertBannerText { return banner }
        if let headline = readableWaveText(guidance?.headline ?? "") { return headline }
        switch resolvedKind {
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
            return !WaveCodeChangesSection.isTemporaryPath(lowered)
        }
    }

    static func isNonCodeOnlyReceipt(
        _ receipt: DeliveryReceipt?,
        filteredChanges: [FileChangeSummary]
    ) -> Bool {
        guard let receipt else { return false }
        if receipt.isNonCodeOnlyMutation {
            return true
        }
        if receipt.isReadOnly && !filteredChanges.isEmpty && filteredChanges.allSatisfy(\.isDataOrDocCategory) {
            return true
        }
        return false
    }

    static func resolvePreferredDeliveryAction(
        for wave: WorkWave,
        useExternalRework: Bool
    ) -> String {
        if wave.isRunning && wave.canSoftInjectSteering {
            return "soft_inject"
        }
        if wave.preferredDeliveryAction == "soft_inject", wave.isRunning, wave.canSoftInjectSteering {
            return "soft_inject"
        }
        if wave.preferredDeliveryAction == "external_comment" || useExternalRework {
            return "external_comment"
        }
        return "copy"
    }

    static func resolveFollowUpActionLabel(
        receipt: DeliveryReceipt?,
        silentRisk: SilentRiskReport?,
        policyViolations: [PolicyViolationItem]?,
        useExternalRework: Bool,
        useSoftInject: Bool = false
    ) -> String {
        let verifiedPass = receipt?.isVerifiedPass == true
        let hasFailingExit = receipt?.isFailingExit == true
        let hasHighRisk = silentRisk?.hasHighRisk == true
        let hasSyntaxOrDowngrade = silentRisk?.findings.contains(where: \.isSyntaxOrDowngrade) == true
        let hasBlockingRisk = silentRisk?.hasBlockingSubstantiveRisk(verifiedPass: verifiedPass) == true
        let hasPolicyViolations = (receipt?.policyViolationCount ?? 0) > 0 || !(policyViolations ?? []).isEmpty

        if receipt?.isUnverifiedMutation == true
            && !hasFailingExit
            && !hasHighRisk
            && !hasSyntaxOrDowngrade
            && !hasBlockingRisk
            && !hasPolicyViolations {
            if useSoftInject { return "静默补跑验证" }
            return useExternalRework ? "写评论补跑…" : "复制补跑验证"
        }
        if useSoftInject { return "静默修复" }
        return useExternalRework ? "写评论返工…" : "复制追问"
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
        let verifiedPass = activeDeliveryReceipt?.isVerifiedPass == true
        let partitioned = SilentRiskReviewBucketer.partition(
            changes: sourceChanges,
            report: wave.silentRisk,
            verifiedPass: verifiedPass
        )
        let hasSubstantiveRisk = wave.silentRisk?.hasBlockingSubstantiveRisk(verifiedPass: verifiedPass) == true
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

    private var currentSchemeAPanel: SchemeAInspectorPanel? {
        if let externalActiveSchemeAPanel {
            return externalActiveSchemeAPanel.wrappedValue
        }
        return activeSchemeAPanel
    }

    private func setCurrentSchemeAPanel(_ next: SchemeAInspectorPanel?) {
        if let externalActiveSchemeAPanel {
            externalActiveSchemeAPanel.wrappedValue = next
        } else {
            activeSchemeAPanel = next
        }
    }

    /// 刘海收起、滑动重开或切换卡片/项目时，重置所有手动展开过的折叠区，恢复「仅展开当前执行步骤」默认态。
    private func resetTransientDisclosureStates() {
        timelineExpanded = false
        codeChangesOverride = nil
        codeChangesShowAll = false
        subtasksExpandedOverride = nil
        planStepsExpandedOverride = nil
        isProgressExpanded = false
        selectedDiffPath = nil
        setCurrentSchemeAPanel(nil)
        expandedHygieneEvidenceKey = nil
        isShowingTopologyDrilldown = false
        topologyFocusNodeId = nil
    }

    /// 仅当灵动岛已收起（展开态与视觉展开态均为 `false`）时，才在 `wave.id` 切换时重置折叠披露状态。
    nonisolated static func shouldResetDisclosuresOnWaveChange(
        isExpanded: Bool,
        visualExpanded: Bool
    ) -> Bool {
        !isExpanded && !visualExpanded
    }

    // MARK: - Body

    var body: some View {
        let changes = sourceChanges
        let steps = allTimelineSteps

        let planSteps = wave.planSteps ?? []
        let isPlanInProgress = planSteps.contains(where: \.isInProgress)
        let isLiveOrActivePlan = wave.isRunning || isPlanInProgress
        let hasSubtasks = (wave.topology?.nodes.count ?? 0) >= 2
            || (wave.mode == .parallelWave && !(wave.isOrchestrated ? wave.childWorkers : wave.workers).isEmpty)
            || !(wave.subagents ?? []).isEmpty
        let sectionWorkspaceCwd = (owningWorkspace?.cwd ?? store.selectedWorkspace?.cwd ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let hasChecklistAuditItems = !(wave.checklistAudit?.items ?? []).isEmpty
        let hasEvidenceSection = !steps.isEmpty
            || !changes.isEmpty
            || hasSubtasks
            || (!isLiveOrActivePlan && (!planSteps.isEmpty || hasChecklistAuditItems))
            || (isFocusCard && (!planSteps.isEmpty || hasChecklistAuditItems))

        let headerHeadlineText = Self.resolveHeaderHeadline(
            for: wave,
            bannerTitle: externalTaskBannerTitle
        )
        let embedsReceiptInHeader = shouldEmbedDeliveryReceiptInHeader(headlineText: headerHeadlineText)
        let settledSummaryInHeader = (!isLiveHeaderState && !embedsReceiptInHeader)
            ? resolvedSettledHeaderSummary
            : nil

        let activeTopology = WaveSubtasksSection.activeTopology(for: wave)
        let isFrameFreeIslandCard = isFocusCard && !isShowingTopologyDrilldown

        let cardSurface = ZStack(alignment: .top) {
            if isShowingTopologyDrilldown, let activeTopology {
                topologyDrilldownCardView(activeTopology)
                    .transition(Self.topologyDrilldownTransition(reduceMotion: reduceMotion))
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    mainCardContent(
                        changes: changes,
                        steps: steps,
                        planSteps: planSteps,
                        isLiveOrActivePlan: isLiveOrActivePlan,
                        hasSubtasks: hasSubtasks,
                        sectionWorkspaceCwd: sectionWorkspaceCwd,
                        hasEvidenceSection: hasEvidenceSection,
                        headerHeadlineText: headerHeadlineText,
                        embedsReceiptInHeader: embedsReceiptInHeader,
                        settledSummaryInHeader: settledSummaryInHeader
                    )
                }
                .transition(Self.topologyMainCardTransition(reduceMotion: reduceMotion))
            }
        }
        .padding(.horizontal, isFrameFreeIslandCard ? 10 : 12)
        .padding(.top, isFrameFreeIslandCard ? 6 : 10)
        .padding(.bottom, isFrameFreeIslandCard ? 6 : 10)
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .clipped()
        .background {
            if isFrameFreeIslandCard {
                Color.clear
            } else {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(PulsePalette.matteDrawer)
            }
        }

        return applyDisclosureLifecycleModifiers(
            applySteeringLifecycleModifiers(cardSurface)
        )
    }

    private var isDockInputEngaged: Bool {
        focusedInlineField != nil
            || isEditingSoftSteering
            || isEditingFollowUpComment
            || isConfirmingHardBrake
            || !softSteeringText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !followUpCommentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var isBtwInputEngaged: Bool {
        focusedInlineField == .btwQuestion
            || !btwQuestionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var canConvertBtwToSteering: Bool {
        wave.supportsLiveSteering
            && wave.steeringCapabilities?.canSoftInject == true
            && (wave.isRunning || statusKind == .stalled)
    }

    private var btwResolvedSessionId: String {
        let primary = wave.primarySessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !primary.isEmpty { return primary }
        return wave.workers.first?.sessionId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    @ViewBuilder
    private func applySteeringLifecycleModifiers<Content: View>(
        _ content: Content
    ) -> some View {
        content
            .onChange(of: wave.isRunning) { _, running in
                if running {
                    isEditingFollowUpComment = false
                    followUpCommentText = ""
                    clearFollowUpCommentAttachments(deleteManagedTempFiles: true)
                    removeInlinePasteKeyMonitorIfUnused()
                    worktreeConfirmMode = nil
                } else if statusKind != .stalled {
                    isSteeringMenuExpanded = false
                    isEditingSoftSteering = false
                    softSteeringText = ""
                    clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                    isConfirmingHardBrake = false
                    removeInlinePasteKeyMonitorIfUnused()
                }
            }
            .onChange(of: pendingSteeringResetToken) { _, token in
                if token != nil {
                    isSteeringMenuExpanded = false
                    isEditingSoftSteering = false
                    softSteeringText = ""
                    clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                    isConfirmingHardBrake = false
                    removeInlinePasteKeyMonitorIfUnused()
                }
            }
            .onChange(of: wave.supportsLiveSteering) { _, supported in
                if !supported {
                    isSteeringMenuExpanded = false
                    isEditingSoftSteering = false
                    softSteeringText = ""
                    clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                    isConfirmingHardBrake = false
                    removeInlinePasteKeyMonitorIfUnused()
                }
            }
            .onChange(of: isDockInputEngaged) { _, engaged in
                let shouldLock = store.isExpanded && engaged
                store.setInlineInputActive(id: "headless-\(wave.id)", active: shouldLock)
                if shouldLock {
                    installInlinePasteKeyMonitorIfNeeded()
                } else {
                    removeInlinePasteKeyMonitorIfUnused()
                }
            }
            .onChange(of: isBtwInputEngaged) { _, engaged in
                store.setInlineInputActive(id: "btw-input-\(wave.id)", active: store.isExpanded && engaged)
            }
            .onChange(of: softSteeringText) { _, newValue in
                guard !isBtwModeActive else { return }
                let detection = Self.detectBtwPrefix(in: newValue)
                guard detection.matched else { return }
                softSteeringText = ""
                isEditingSoftSteering = false
                btwQuestionText = detection.remainder
                activateBtwMode(openStandalone: false)
            }
            .onChange(of: followUpCommentText) { _, newValue in
                guard !isBtwModeActive else { return }
                let detection = Self.detectBtwPrefix(in: newValue)
                guard detection.matched else { return }
                followUpCommentText = ""
                isEditingFollowUpComment = false
                btwQuestionText = detection.remainder
                activateBtwMode(openStandalone: false)
            }
            .onChange(of: isShowingTopologyDrilldown) { _, showing in
                store.setReadingOverlayActive(showing, id: "topology-\(wave.id)")
            }
            .onChange(of: isConfirmingRollbackOverlay || isConfirmingFileRollbackOverlay) { _, active in
                store.setReadingOverlayActive(active, id: "rollback-\(wave.id)")
            }
            .onChange(of: isEditingSoftSteering) { _, editing in
                if editing {
                    installInlinePasteKeyMonitorIfNeeded()
                    store.setInlineInputActive(id: "headless-\(wave.id)", active: true)
                    Task { @MainActor in
                        focusedInlineField = .softSteering
                        try? await Task.sleep(nanoseconds: 35_000_000)
                        if isEditingSoftSteering && focusedInlineField != .softSteering {
                            focusedInlineField = .softSteering
                        }
                    }
                } else if focusedInlineField == .softSteering {
                    focusedInlineField = nil
                }
            }
            .onChange(of: isEditingFollowUpComment) { _, editing in
                if editing {
                    installInlinePasteKeyMonitorIfNeeded()
                    store.setInlineInputActive(id: "headless-\(wave.id)", active: true)
                    Task { @MainActor in
                        focusedInlineField = .followUpComment
                        try? await Task.sleep(nanoseconds: 35_000_000)
                        if isEditingFollowUpComment && focusedInlineField != .followUpComment {
                            focusedInlineField = .followUpComment
                        }
                    }
                } else if focusedInlineField == .followUpComment {
                    focusedInlineField = nil
                }
            }
            .onChange(of: focusedInlineField) { oldField, newField in
                if oldField == .softSteering,
                   newField == nil,
                   softSteeringText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   softSteeringAttachments.isEmpty {
                    withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                        isEditingSoftSteering = false
                    }
                }
                if oldField == .followUpComment,
                   newField == nil,
                   followUpCommentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   followUpCommentAttachments.isEmpty {
                    withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                        isEditingFollowUpComment = false
                    }
                }
            }
    }

    @ViewBuilder
    private func applyDisclosureLifecycleModifiers<Content: View>(_ content: Content) -> some View {
        content
            .onChange(of: wave.id) { oldWaveId, _ in
                if Self.shouldResetDisclosuresOnWaveChange(
                    isExpanded: store.isExpanded,
                    visualExpanded: store.visualExpanded
                ) {
                    resetTransientDisclosureStates()
                } else {
                    // 灵动岛仍处于展开聚焦态时，仅清理严格绑定旧 waveId 的瞬态项，
                    // 保留用户已点开的 改动 / 执行步骤 / 清单 面板与展开状态。
                    selectedDiffPath = nil
                    expandedHygieneEvidenceKey = nil
                    isShowingTopologyDrilldown = false
                    topologyFocusNodeId = nil
                }
                worktreeConfirmMode = nil
                isSteeringMenuExpanded = false
                isEditingSoftSteering = false
                softSteeringText = ""
                clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                isConfirmingHardBrake = false
                isEditingFollowUpComment = false
                followUpCommentText = ""
                clearFollowUpCommentAttachments(deleteManagedTempFiles: true)
                isBtwModeActive = false
                btwQuestionText = ""
                isStandaloneBtwComposerOpen = false
                store.setInlineInputActive(id: "btw-input-\(oldWaveId)", active: false)
                removeInlinePasteKeyMonitor()
            }
            .onChange(of: store.selectedWorkspaceId) { _, _ in
                resetTransientDisclosureStates()
            }
            .onChange(of: store.isExpanded) { _, expanded in
                if !expanded {
                    isSteeringMenuExpanded = false
                    isEditingSoftSteering = false
                    softSteeringText = ""
                    clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                    isConfirmingHardBrake = false
                    isEditingFollowUpComment = false
                    followUpCommentText = ""
                    clearFollowUpCommentAttachments(deleteManagedTempFiles: true)
                    isBtwModeActive = false
                    btwQuestionText = ""
                    isStandaloneBtwComposerOpen = false
                    removeInlinePasteKeyMonitor()
                    worktreeConfirmMode = nil
                    focusedInlineField = nil
                    store.setInlineInputActive(id: "headless-\(wave.id)", active: false)
                    store.setInlineInputActive(id: "btw-input-\(wave.id)", active: false)
                    if !store.visualExpanded && !store.isAnimatingExpansion {
                        resetTransientDisclosureStates()
                    }
                }
            }
            .onChange(of: store.visualExpanded) { _, expanded in
                if !expanded && !store.isExpanded && !store.isAnimatingExpansion {
                    resetTransientDisclosureStates()
                }
            }
            .onChange(of: store.isAnimatingExpansion) { _, animating in
                if !animating && !store.isExpanded && !store.visualExpanded {
                    resetTransientDisclosureStates()
                }
            }
            .onChange(of: drawerVisible) { _, visible in
                if !visible && !store.isExpanded && !store.visualExpanded && !store.isAnimatingExpansion {
                    resetTransientDisclosureStates()
                }
            }
            .onChange(of: wave.topology == nil) { _, isNil in
                if isNil {
                    isShowingTopologyDrilldown = false
                    topologyFocusNodeId = nil
                }
            }
            .onDisappear {
                removeInlinePasteKeyMonitor()
                clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                clearFollowUpCommentAttachments(deleteManagedTempFiles: true)
                focusedInlineField = nil
                isConfirmingRollbackOverlay = false
                isConfirmingFileRollbackOverlay = false
                store.setInlineInputActive(id: "headless-\(wave.id)", active: false)
                store.setInlineInputActive(id: "btw-input-\(wave.id)", active: false)
                store.setReadingOverlayActive(false, id: "topology-\(wave.id)")
                store.setReadingOverlayActive(false, id: "rollback-\(wave.id)")
            }
    }

    static let topologyDrilldownPushOffset: CGFloat = 32
    static let topologyMainCardPushOffset: CGFloat = -24
    static let topologyDrilldownExitDuration: Double = 0.14
    static let topologyMainCardExitDuration: Double = 0.12

    static func topologyDrilldownTransition(reduceMotion: Bool) -> AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(
            insertion: .modifier(
                active: HorizontalSlideOpacityModifier(
                    xOffset: topologyDrilldownPushOffset,
                    opacity: 0
                ),
                identity: HorizontalSlideOpacityModifier(xOffset: 0, opacity: 1)
            ).animation(NotchMotion.contentResize),
            removal: .modifier(
                active: HorizontalSlideOpacityModifier(
                    xOffset: topologyDrilldownPushOffset,
                    opacity: 0
                ),
                identity: HorizontalSlideOpacityModifier(xOffset: 0, opacity: 1)
            ).animation(.easeOut(duration: topologyDrilldownExitDuration))
        )
    }

    static func topologyMainCardTransition(reduceMotion: Bool) -> AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(
            insertion: .modifier(
                active: HorizontalSlideOpacityModifier(
                    xOffset: topologyMainCardPushOffset,
                    opacity: 0
                ),
                identity: HorizontalSlideOpacityModifier(xOffset: 0, opacity: 1)
            ).animation(NotchMotion.contentResize),
            removal: .modifier(
                active: HorizontalSlideOpacityModifier(
                    xOffset: topologyMainCardPushOffset,
                    opacity: 0
                ),
                identity: HorizontalSlideOpacityModifier(xOffset: 0, opacity: 1)
            ).animation(.easeOut(duration: topologyMainCardExitDuration))
        )
    }

    @ViewBuilder
    private func topologyDrilldownCardView(_ activeTopology: AgentTopologyTree) -> some View {
        WaveTopologyDrilldownView(
            topology: activeTopology,
            waveIsRunning: wave.isRunning,
            initialFocusNodeId: topologyFocusNodeId,
            onBack: {
                withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                    isShowingTopologyDrilldown = false
                    topologyFocusNodeId = nil
                }
            },
            onCopyRemediation: { prompt in
                store.copyToClipboard(prompt, toast: "定向修复指令已复制 ✓")
            },
            onOpenNodeDiff: { path in
                let workspaceCwd = (owningWorkspace?.cwd ?? store.selectedWorkspace?.cwd ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let waveCommands = Self.extractCommandTexts(from: wave)
                let waveReferencedRepoRoots = Self.resolveExtraRepoRoots(
                    for: wave,
                    workspaceCwd: workspaceCwd,
                    commands: waveCommands
                )
                openWaveDiffWindow(
                    initialSelectedPath: path,
                    changes: wave.codeChanges ?? [],
                    workspaceCwd: workspaceCwd,
                    extraRepoRoots: waveReferencedRepoRoots
                )
            },
            onJumpToHost: {
                store.activateWavePanel(wave, workspace: store.selectedWorkspace ?? owningWorkspace)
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

    private var effectivePlanStepsExpandedBinding: Binding<Bool> {
        let defaultExpanded = false
        return Binding(
            get: { planStepsExpandedOverride ?? defaultExpanded },
            set: { planStepsExpandedOverride = $0 }
        )
    }

    private struct WaveDiffInspectionContext {
        let canOpenDiff: Bool
    }

    private func computeWaveDiffInspectionContext(
        workspaceCwd: String,
        changes: [FileChangeSummary]
    ) -> WaveDiffInspectionContext {
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else {
            return WaveDiffInspectionContext(canOpenDiff: false)
        }
        let nonTempChanges = changes.filter { !WaveCodeChangesSection.isTemporaryPath($0.path) }
        if nonTempChanges.contains(where: { FileDiffReader.isInspectableLocalChangePath($0.path, workspaceCwd: trimmedCwd) }) {
            return WaveDiffInspectionContext(canOpenDiff: true)
        }
        let waveCommands = Self.extractCommandTexts(from: wave)
        let mutatingRepos = FileDiffReader.extractReferencedLocalRepoDirs(
            from: waveCommands,
            baseCwd: trimmedCwd,
            mutatingOnly: true
        )
        let diffButtonExtraRepoRoots = Self.mergeUniqueCanonicalRepoRoots(
            base: wave.referencedRepoRoots ?? [],
            extra: mutatingRepos
        )
        let canOpen = Self.canToggleWaveDiff(
            workspaceCwd: trimmedCwd,
            changes: changes,
            targetRepo: wave.externalTask?.targetRepo,
            receipt: activeDeliveryReceipt,
            extraRepoRoots: diffButtonExtraRepoRoots,
            commands: waveCommands,
            precomputedMutatingRepos: mutatingRepos
        )
        return WaveDiffInspectionContext(canOpenDiff: canOpen)
    }

    @ViewBuilder
    private func mainCardContent(
        changes: [FileChangeSummary],
        steps: [TurnTimelineStep],
        planSteps: [PlanStepItem],
        isLiveOrActivePlan: Bool,
        hasSubtasks: Bool,
        sectionWorkspaceCwd: String,
        hasEvidenceSection: Bool,
        headerHeadlineText: String?,
        embedsReceiptInHeader: Bool,
        settledSummaryInHeader: String?
    ) -> some View {
        let isStalled = statusKind == .stalled
        let effectiveWaveRunning = wave.isRunning && !isStalled
        let hasUnifiedAlert = !unifiedRunningAlertEntries.isEmpty
        let hasStopFault = !wave.isRunning
            && wave.stopAttribution?.isLlmFault == true
            && !(wave.stopAttribution?.reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasFallbackAlert = Self.resolveFinishedAlertStripContent(
            wave: wave,
            alertBannerFallback: alertBannerFallback,
            guidanceFallback: guidanceFallback,
            repeatedFailureText: repeatedFailureText
        ) != nil
        let needsDiffInspection = (hasEvidenceSection && isFocusCard)
            || (hasSettledDeliveryReceipt && (embedsReceiptInHeader || (!hasUnifiedAlert && !hasStopFault && !hasFallbackAlert)))
        let diffInspection = needsDiffInspection
            ? computeWaveDiffInspectionContext(workspaceCwd: sectionWorkspaceCwd, changes: changes)
            : nil

        // Zone 1: 干净头部（移除脆弱 ··· 盲盒，仅保留标题、元信息与右上单一外跳 ↗）
        headerZone(
            headlineText: headerHeadlineText,
            triggerLine: nil,
            embedsReceiptInHeader: embedsReceiptInHeader,
            settledSummaryInHeader: settledSummaryInHeader,
            precomputedDiffInspection: diffInspection
        )

        if allowsOnboardingBubble,
           isFocusCard,
           let step = store.activeOnboardingStep,
           step == .mascotNarrate || step == .jumpToHost {
            let pointerEdge: CoachmarkPointerEdge = {
                switch step {
                case .mascotNarrate:
                    return .topLeading(inset: 16)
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

        // Zone 2: 单轨主告警位（同一时刻最多 1 条横幅：stalled/failing > blocking silent risk > unverified > neutral settled）
        if hasUnifiedAlert {
            unifiedRunningAlertPanel
        } else if hasStopFault {
            stopAttributionStrip
        } else if hasFallbackAlert {
            fallbackFinishedAlertStrip
        } else if !embedsReceiptInHeader {
            deliveryReceiptStrip(
                embeddedInHeader: false,
                precomputedDiffInspection: diffInspection
            )
        }

        testTamperingWarningStrip
        flightPeerConflictStrip
        worktreeSettledActionStrip
        worktreeCreatedQuickAccessStrip
        siblingWorktreeOverlapStrip
        contractConflictStrip
        fileConflictIsolationStrip
        nativeWaitingUserStrip
        historicalTrapStrip
        if !hasUnifiedAlert && !hasStopFault {
            finishedPolicyViolationsStrip
        }
        let promotedProgressNoteToHeader = !embedsReceiptInHeader
            && headerHeadlineText == nil
            && hasLiveProgressNote
        if !promotedProgressNoteToHeader {
            progressNoteBlock(asHeroIntent: false)
        }
        if isFocusCard && !isStalled {
            WaveConclusionSection(
                wave: wave,
                promptText: primaryHeadlineText,
                activeDeliveryReceipt: activeDeliveryReceipt,
                suppressDeliveryLine: settledSummaryInHeader != nil,
                isStalled: isStalled,
                isSchemeAQuotedReply: true,
                onCopyInlineToken: { token in
                    store.copyToClipboard(token, toast: "已复制 \(token)")
                }
            )
        }
        if isLiveOrActivePlan && !isFocusCard {
            WavePlanStepsSection(
                steps: planSteps,
                checklistAudit: wave.checklistAudit,
                isWaveRunning: effectiveWaveRunning,
                isExpanded: effectivePlanStepsExpandedBinding,
                onWaiveItem: wave.primarySessionId.isEmpty ? nil : { itemId in
                    store.waiveChecklist(
                        sessionId: wave.primarySessionId,
                        waveId: wave.id,
                        itemIds: [itemId]
                    )
                }
            )
        }

        // Zone 3: 有界可滚动中段证据区（紧凑时不撑高，展开超过 280pt 自动内滚，绝不挤掉 Zone 4）
        let evidenceContent = VStack(alignment: .leading, spacing: isFocusCard ? 8 : 6) {
            if hasEvidenceSection {
                if isFocusCard {
                    schemeAEvidenceClusterView(
                        changes: changes,
                        steps: steps,
                        planSteps: planSteps,
                        effectiveWaveRunning: effectiveWaveRunning,
                        hasSubtasks: hasSubtasks,
                        sectionWorkspaceCwd: sectionWorkspaceCwd,
                        precomputedDiffInspection: diffInspection
                    )
                } else {
                    mainCardEvidenceSection(
                        changes: changes,
                        steps: steps,
                        planSteps: planSteps,
                        isLiveOrActivePlan: isLiveOrActivePlan,
                        effectiveWaveRunning: effectiveWaveRunning,
                        hasSubtasks: hasSubtasks,
                        sectionWorkspaceCwd: sectionWorkspaceCwd
                    )
                }
            }

            if !isStalled && !isFocusCard {
                WaveConclusionSection(
                    wave: wave,
                    promptText: primaryHeadlineText,
                    activeDeliveryReceipt: activeDeliveryReceipt,
                    suppressDeliveryLine: settledSummaryInHeader != nil,
                    isStalled: isStalled,
                    onCopyInlineToken: { token in
                        store.copyToClipboard(token, toast: "已复制 \(token)")
                    }
                )
            }

            autoCompactReceiptStrip
            liveDistillStrip
            immuneReadyHintStrip
            stalePiBeaconHintStrip
        }

        evidenceContent
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, (isFocusCard && (hasEvidenceSection || visibleStalePiBeaconWorkspace != nil)) ? 8 : 0)

        // Zone 3.5: 阅后即焚 /btw 旁路问答浮条（紧贴底栏正上方，零系统 .popover / Menu）
        btwSideAskStripSlot

        // Zone 4: 固定底部交互槽（永远锚定在卡片底缘，严格独立于 Zone 3 滚动区之外）
        if hasVisibleBottomCommandDock {
            pinnedBottomCommandDock
                .padding(.top, isFocusCard ? 8 : 0)
        }
    }

    private var hasLiveProgressNote: Bool {
        guard wave.isRunning,
              let raw = wave.liveProgressNote?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return false
        }
        return !raw.isEmpty
    }

    private var hasVisibleBottomCommandDock: Bool {
        let isStalled = statusKind == .stalled
        if (wave.isRunning || isStalled) && wave.supportsLiveSteering {
            return true
        }
        if Self.shouldShowSettledExternalTaskReworkTrigger(for: wave), wave.externalTask != nil {
            return true
        }
        return isStandaloneBtwComposerOpen
    }

    @ViewBuilder
    private func schemeAEvidenceClusterView(
        changes: [FileChangeSummary],
        steps: [TurnTimelineStep],
        planSteps: [PlanStepItem],
        effectiveWaveRunning: Bool,
        hasSubtasks: Bool,
        sectionWorkspaceCwd: String,
        precomputedDiffInspection: WaveDiffInspectionContext? = nil
    ) -> some View {
        let canRollbackFiles = Self.canRollbackCheckpointFiles(
            checkpoint: wave.checkpoint,
            workspaceCwd: sectionWorkspaceCwd
        )
        let useExternalRework = Self.shouldShowSettledExternalTaskReworkTrigger(for: wave)
        let settledOrAnimatingVisible = store.isExpanded || store.visualExpanded || store.isAnimatingExpansion
        let planSummary = buildSchemeAPlanSummary(
            planSteps: planSteps,
            effectiveWaveRunning: effectiveWaveRunning
        )
        let stepsSummary = buildSchemeAStepsSummary(
            steps: steps,
            effectiveWaveRunning: effectiveWaveRunning,
            isDrawerVisible: settledOrAnimatingVisible
        )
        let filesSummary = buildSchemeAFilesSummary(changes: changes)
        let canOpenFullDiff = (precomputedDiffInspection ?? computeWaveDiffInspectionContext(
            workspaceCwd: sectionWorkspaceCwd,
            changes: changes
        )).canOpenDiff
        let fullDiffTargetPath = Self.preferredDiffTargetPath(
            codeChanges: changes,
            silentRisk: wave.silentRisk
        )

        let defaultPlanOpen = false
        let resolvedActivePanel: SchemeAInspectorPanel? = {
            if let currentPanel = currentSchemeAPanel {
                return currentPanel
            }
            return defaultPlanOpen ? .plan : nil
        }()
        let activePanelBinding = Binding<SchemeAInspectorPanel?>(
            get: { resolvedActivePanel },
            set: { setCurrentSchemeAPanel($0) }
        )

        VStack(alignment: .leading, spacing: 8) {
            SchemeATelemetryTilesRow(
                plan: planSummary,
                steps: stepsSummary,
                files: filesSummary,
                activePanel: activePanelBinding,
                onTogglePanel: { panel in
                    toggleSchemeAPanel(panel, current: resolvedActivePanel)
                },
                onOpenFullWaveDiff: canOpenFullDiff ? {
                    let waveCommands = Self.extractCommandTexts(from: wave)
                    let waveReferencedRepoRoots = Self.resolveExtraRepoRoots(
                        for: wave,
                        workspaceCwd: sectionWorkspaceCwd,
                        commands: waveCommands
                    )
                    openWaveDiffWindow(
                        initialSelectedPath: fullDiffTargetPath,
                        changes: changes,
                        workspaceCwd: sectionWorkspaceCwd,
                        extraRepoRoots: waveReferencedRepoRoots
                    )
                } : nil,
                planDrawer: {
                    WavePlanStepsSection(
                        steps: planSteps,
                        checklistAudit: wave.checklistAudit,
                        isWaveRunning: effectiveWaveRunning,
                        isExpanded: .constant(true),
                        onWaiveItem: wave.primarySessionId.isEmpty ? nil : { itemId in
                            store.waiveChecklist(
                                sessionId: wave.primarySessionId,
                                waveId: wave.id,
                                itemIds: [itemId]
                            )
                        },
                        embeddedInDrawer: true
                    )
                },
                stepsDrawer: {
                    WaveTimelineSection(
                        allSteps: steps,
                        isWaveRunning: effectiveWaveRunning,
                        waveStartedAtMs: wave.startedAt,
                        liveStepStartedAtMs: liveStepStartedAt,
                        sourceChanges: changes,
                        isDrawerVisible: settledOrAnimatingVisible,
                        defaultCollapsedWhenSettled: true,
                        isExpanded: .constant(true),
                        embeddedInDrawer: true
                    )
                },
                filesDrawer: {
                    waveCodeChangesSectionView(
                        changes: changes,
                        effectiveWaveRunning: effectiveWaveRunning,
                        sectionWorkspaceCwd: sectionWorkspaceCwd,
                        canRollbackFiles: canRollbackFiles,
                        useExternalRework: useExternalRework,
                        embeddedInDrawer: true
                    )
                }
            )

            if hasSubtasks {
                waveSubtasksSectionView(
                    conflictingSessionIds: conflictingSessionIds,
                    useSchemeAMatteTile: true
                )
            }
        }
    }

    private func toggleSchemeAPanel(_ panel: SchemeAInspectorPanel, current: SchemeAInspectorPanel?) {
        let applyChange = {
            if current == panel {
                setCurrentSchemeAPanel(nil)
            } else {
                setCurrentSchemeAPanel(panel)
            }
        }
        if reduceMotion {
            applyChange()
        } else {
            withAnimation(NotchMotion.contentResize) {
                applyChange()
            }
        }
    }

    private func buildSchemeAPlanSummary(
        planSteps: [PlanStepItem],
        effectiveWaveRunning: Bool
    ) -> SchemeAPlanTileSummary? {
        let auditItems = wave.checklistAudit?.items ?? []
        let hasAuditItems = !auditItems.isEmpty
        guard hasAuditItems || !planSteps.isEmpty else { return nil }

        let totalCount = hasAuditItems ? (wave.checklistAudit?.highWaterTotal ?? auditItems.count) : planSteps.count
        let doneCount = hasAuditItems
            ? (wave.checklistAudit?.resolvedCount ?? auditItems.filter(\.isResolved).count)
            : planSteps.filter(\.isDone).count
        let failedCount = hasAuditItems
            ? (wave.checklistAudit?.failedCount ?? auditItems.filter(\.isFailed).count)
            : planSteps.filter(\.isFailed).count
        let unresolvedCount = hasAuditItems
            ? (wave.checklistAudit?.unresolvedCount ?? max(0, totalCount - doneCount))
            : planSteps.filter { !$0.isDone }.count

        let statusText: String
        let statusTint: Color
        let hasWarningHighlight: Bool
        if unresolvedCount == 0 {
            statusText = "完成"
            statusTint = PulsePalette.metaText
            hasWarningHighlight = false
        } else if effectiveWaveRunning {
            statusText = "进行"
            statusTint = PulsePalette.secondaryText
            hasWarningHighlight = false
        } else if failedCount > 0 {
            statusText = "\(failedCount) 失败"
            statusTint = PulsePalette.coral
            hasWarningHighlight = true
        } else {
            statusText = "\(unresolvedCount) 未完"
            statusTint = PulsePalette.amber
            hasWarningHighlight = true
        }

        return SchemeAPlanTileSummary(
            doneCount: doneCount,
            totalCount: totalCount,
            statusText: statusText,
            statusTint: statusTint,
            hasWarningHighlight: hasWarningHighlight
        )
    }

    private func buildSchemeAStepsSummary(
        steps: [TurnTimelineStep],
        effectiveWaveRunning: Bool,
        isDrawerVisible: Bool
    ) -> SchemeAStepsTileSummary? {
        let deduped = WaveTimelineSection.deduplicatedSteps(steps)
        guard !deduped.isEmpty else { return nil }
        let liveStep = deduped.last(where: \.isRunning) ?? deduped.last
        let liveStepStartedAtMs: Double? = (liveStep?.isRunning == true)
            ? ((liveStep?.ts ?? 0) > 0 ? liveStep?.ts : liveStepStartedAt)
            : nil
        // 中间 bash/编译/单测非零退出属于 Coding Agent 常规自愈回路，不在折叠瓦片透出红色「有异常」制造干扰。
        return SchemeAStepsTileSummary(
            stepCount: deduped.count,
            isWaveRunning: effectiveWaveRunning,
            liveStepStartedAtMs: liveStepStartedAtMs,
            waveStartedAtMs: wave.startedAt,
            isDrawerVisible: isDrawerVisible,
            settledStatusText: "已完成"
        )
    }

    private func buildSchemeAFilesSummary(changes: [FileChangeSummary]) -> SchemeAFilesTileSummary? {
        guard !changes.isEmpty else { return nil }
        let totalAdded = changes.reduce(0) { $0 + max(0, $1.addedLines) }
        let totalRemoved = changes.reduce(0) { $0 + max(0, $1.removedLines) }
        let title: String = {
            switch WaveCodeChangesSection.resolvedSectionTitle(for: changes) {
            case "代码改动": return "代码改动"
            case "数据与文档改动": return "文档改动"
            default: return "文件改动"
            }
        }()
        let hasRisk = wave.silentRisk?.hasFindings == true
        let riskTint: Color = (wave.silentRisk?.hasHighRisk == true) ? PulsePalette.coral : PulsePalette.amber
        return SchemeAFilesTileSummary(
            fileCount: changes.count,
            addedLines: totalAdded,
            removedLines: totalRemoved,
            title: title,
            hasRiskIndicator: hasRisk,
            riskTint: riskTint
        )
    }

    @ViewBuilder
    private func mainCardEvidenceSection(
        changes: [FileChangeSummary],
        steps: [TurnTimelineStep],
        planSteps: [PlanStepItem],
        isLiveOrActivePlan: Bool,
        effectiveWaveRunning: Bool,
        hasSubtasks: Bool,
        sectionWorkspaceCwd: String
    ) -> some View {
        let canRollbackFiles = Self.canRollbackCheckpointFiles(
            checkpoint: wave.checkpoint,
            workspaceCwd: sectionWorkspaceCwd
        )
        let useExternalRework = Self.shouldShowSettledExternalTaskReworkTrigger(for: wave)

        let settledOrAnimatingVisible = store.isExpanded || store.visualExpanded || store.isAnimatingExpansion

        if isLiveOrActivePlan {
            VStack(alignment: .leading, spacing: 4) {
                Hairline()

                WaveTimelineSection(
                    allSteps: steps,
                    isWaveRunning: effectiveWaveRunning,
                    waveStartedAtMs: wave.startedAt,
                    liveStepStartedAtMs: liveStepStartedAt,
                    sourceChanges: changes,
                    isDrawerVisible: settledOrAnimatingVisible,
                    defaultCollapsedWhenSettled: true,
                    isExpanded: $timelineExpanded
                )
                waveCodeChangesSectionView(
                    changes: changes,
                    effectiveWaveRunning: effectiveWaveRunning,
                    sectionWorkspaceCwd: sectionWorkspaceCwd,
                    canRollbackFiles: canRollbackFiles,
                    useExternalRework: useExternalRework
                )
                waveSubtasksSectionView(conflictingSessionIds: conflictingSessionIds)
            }
        } else {
            let hasSecondaryFoldables = !planSteps.isEmpty || !steps.isEmpty || hasSubtasks
            VStack(alignment: .leading, spacing: 4) {
                Hairline()

                waveCodeChangesSectionView(
                    changes: changes,
                    effectiveWaveRunning: effectiveWaveRunning,
                    sectionWorkspaceCwd: sectionWorkspaceCwd,
                    canRollbackFiles: canRollbackFiles,
                    useExternalRework: useExternalRework
                )

                if hasSecondaryFoldables {
                    WavePlanStepsSection(
                        steps: planSteps,
                        checklistAudit: wave.checklistAudit,
                        isWaveRunning: effectiveWaveRunning,
                        isExpanded: effectivePlanStepsExpandedBinding,
                        onWaiveItem: wave.primarySessionId.isEmpty ? nil : { itemId in
                            store.waiveChecklist(
                                sessionId: wave.primarySessionId,
                                waveId: wave.id,
                                itemIds: [itemId]
                            )
                        }
                    )
                    WaveTimelineSection(
                        allSteps: steps,
                        isWaveRunning: effectiveWaveRunning,
                        waveStartedAtMs: wave.startedAt,
                        liveStepStartedAtMs: liveStepStartedAt,
                        sourceChanges: changes,
                        isDrawerVisible: settledOrAnimatingVisible,
                        defaultCollapsedWhenSettled: true,
                        isExpanded: $timelineExpanded
                    )
                    waveSubtasksSectionView(conflictingSessionIds: conflictingSessionIds)
                }
            }
        }
    }

    private var pendingSteeringResetToken: String? {
        wave.pendingHeadlessSteering.map { "\($0.id):\($0.mode.rawValue)" }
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
        guard !wave.isRunning, statusKind != .stalled, let receipt = wave.deliveryReceipt else { return nil }
        if receipt.isReadOnly {
            guard Self.isNonCodeOnlyReceipt(receipt, filteredChanges: sourceChanges) else { return nil }
            return receipt
        }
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

    private func waveCodeChangesSectionView(
        changes: [FileChangeSummary],
        effectiveWaveRunning: Bool,
        sectionWorkspaceCwd: String,
        canRollbackFiles: Bool,
        useExternalRework: Bool,
        embeddedInDrawer: Bool = false
    ) -> some View {
        WaveCodeChangesSection(
            sourceChanges: changes,
            isFocusCard: isFocusCard,
            isWaveRunning: effectiveWaveRunning,
            overrideExpanded: $codeChangesOverride,
            showAll: $codeChangesShowAll,
            workspaceCwd: sectionWorkspaceCwd,
            selectedDiffPath: $selectedDiffPath,
            preferredAgentType: headerAgentType,
            silentRisk: wave.silentRisk,
            isVerifiedDelivery: isVerifiedDeliveryForChanges,
            isVerifiedPass: activeDeliveryReceipt?.isVerifiedPass == true,
            isSandboxBlocked: wave.deliveryReceipt?.isSandboxBlocked == true,
            suppressUnverifiedBadge: activeDeliveryReceipt?.isUnverifiedMutation == true,
            canRollbackFiles: canRollbackFiles,
            isCheckpointBusy: store.checkpointBusyWaveIds.contains(wave.id),
            onRollbackFile: canRollbackFiles ? { filePath in
                store.rollbackWaveCheckpoint(
                    cwd: sectionWorkspaceCwd,
                    waveId: wave.id,
                    checkpointId: wave.checkpoint?.checkpointId,
                    filePaths: [filePath],
                    reason: Self.rollbackReason(for: wave),
                    onResult: { _ in }
                )
            } : nil,
            onConfirmingFileRollbackChange: { active in
                isConfirmingFileRollbackOverlay = active
            },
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
                let actionMode = Self.resolvePreferredDeliveryAction(for: wave, useExternalRework: useExternalRework)
                if actionMode == "soft_inject" && !sectionWorkspaceCwd.isEmpty {
                    store.enqueueHeadlessSteering(
                        cwd: sectionWorkspaceCwd,
                        sessionId: steeringSessionId,
                        mode: .softInject,
                        message: prompt,
                        onResult: { ok in
                            if ok {
                                store.showToast("静默修复已排队，下步自动注入 ✓")
                            }
                        }
                    )
                } else if useExternalRework {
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
            riskFixButtonLabel: Self.resolvePreferredDeliveryAction(for: wave, useExternalRework: useExternalRework) == "soft_inject"
                ? "静默修复"
                : (useExternalRework ? "写评论修隐患…" : "复制修复指令"),
            onPersistRiskAsRule: { finding in
                let draft = IncidentRuleDraftBuilder.fromSilentRiskFinding(
                    finding,
                    cwd: sectionWorkspaceCwd.isEmpty ? nil : sectionWorkspaceCwd
                )
                store.openCodeRuleDraftInSettings(draft)
            },
            onOpenFileDiff: { path in
                let waveCommands = Self.extractCommandTexts(from: wave)
                let waveReferencedRepoRoots = Self.resolveExtraRepoRoots(
                    for: wave,
                    workspaceCwd: sectionWorkspaceCwd,
                    commands: waveCommands
                )
                openWaveDiffWindow(
                    initialSelectedPath: path,
                    changes: changes,
                    workspaceCwd: sectionWorkspaceCwd,
                    extraRepoRoots: waveReferencedRepoRoots
                )
            },
            isDrawerSettledVisible: store.isExpanded || store.visualExpanded || store.isAnimatingExpansion,
            embeddedInDrawer: embeddedInDrawer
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

    struct IncompletePlanSummary: Equatable {
        let doneCount: Int
        let totalCount: Int
        let failedCount: Int
        let skippedCount: Int
        let droppedCount: Int
        let autoBlockCount: Int
        let isGateViolated: Bool
        let unfinishedTitles: [String]
        let customFollowUpPrompt: String?

        init(
            doneCount: Int,
            totalCount: Int,
            failedCount: Int,
            skippedCount: Int,
            droppedCount: Int = 0,
            autoBlockCount: Int = 0,
            isGateViolated: Bool = false,
            unfinishedTitles: [String],
            customFollowUpPrompt: String? = nil
        ) {
            self.doneCount = doneCount
            self.totalCount = totalCount
            self.failedCount = failedCount
            self.skippedCount = skippedCount
            self.droppedCount = droppedCount
            self.autoBlockCount = autoBlockCount
            self.isGateViolated = isGateViolated
            self.unfinishedTitles = unfinishedTitles
            self.customFollowUpPrompt = customFollowUpPrompt
        }

        var unfinishedCount: Int { unfinishedTitles.count }
        var pendingOrActiveCount: Int { max(0, unfinishedCount - failedCount - skippedCount - droppedCount) }

        var headline: String {
            let blockSuffix = autoBlockCount > 0 ? "（已自动打回 \(autoBlockCount) 次）" : ""
            if droppedCount > 0 && pendingOrActiveCount > 0 {
                return "还有 \(unfinishedCount) 项计划未完成（\(doneCount)/\(totalCount) · 含 \(droppedCount) 项已删去）\(blockSuffix)"
            }
            if droppedCount > 0 {
                return "有 \(droppedCount) 项计划被删去（\(doneCount)/\(totalCount)）\(blockSuffix)"
            }
            if failedCount > 0 {
                return "计划有 \(failedCount) 项失败（\(doneCount)/\(totalCount)）\(blockSuffix)"
            }
            if pendingOrActiveCount > 0 && skippedCount > 0 {
                return "还有 \(pendingOrActiveCount) 项计划未完成，\(skippedCount) 项已跳过（\(doneCount)/\(totalCount)）\(blockSuffix)"
            }
            if pendingOrActiveCount > 0 {
                return "还有 \(pendingOrActiveCount) 项计划未完成（\(doneCount)/\(totalCount)）\(blockSuffix)"
            }
            return "有 \(skippedCount) 项计划被跳过（\(doneCount)/\(totalCount)）\(blockSuffix)"
        }

        var detailLine: String? {
            guard let first = unfinishedTitles.first else { return nil }
            let prefix: String
            if droppedCount > 0 && pendingOrActiveCount == 0 && failedCount == 0 {
                prefix = "已删去"
            } else if failedCount == 0 && pendingOrActiveCount == 0 && droppedCount == 0 && skippedCount > 0 {
                prefix = "已跳过"
            } else {
                prefix = "未完成"
            }
            if unfinishedTitles.count == 1 {
                return "\(prefix)：\(first)"
            }
            return "\(prefix)：\(first) 等 \(unfinishedTitles.count) 项"
        }

        var followUpPrompt: String {
            if let custom = customFollowUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
               !custom.isEmpty {
                return custom
            }
            let items = unfinishedTitles.prefix(3).joined(separator: "、")
            if droppedCount > 0 {
                return "清单中仍有 \(unfinishedTitles.count) 项未完成（含已删去项：\(items)），请继续补完或说明取消原因。"
            }
            if failedCount > 0 {
                return "清单尚有未通过项（\(items)），请排查失败原因并补齐剩余步骤后再收口。"
            }
            if pendingOrActiveCount == 0 && skippedCount > 0 {
                return "清单有 \(skippedCount) 项被跳过（\(items)），请确认是否需要补做或说明跳过原因。"
            }
            return "清单目前仅完成 \(doneCount)/\(totalCount)，仍有未完成项（\(items)），请继续完成或说明未执行原因。"
        }
    }

    static func resolveIncompletePlanSummary(
        for wave: WorkWave,
        kind: WaveStatusKind? = nil
    ) -> IncompletePlanSummary? {
        let resolvedKind = kind ?? resolveStatusKind(for: wave)
        guard !wave.isRunning,
              resolvedKind != .stalled,
              resolvedKind != .aborted else {
            return nil
        }
        if let audit = wave.checklistAudit {
            guard audit.isGateViolated, audit.unresolvedCount > 0 else {
                return nil
            }
            let unresolvedTitles = audit.items
                .filter { !$0.isResolved }
                .map { item -> String in
                    let t = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
                    return t.isEmpty ? "未命名步骤" : t
                }
            return IncompletePlanSummary(
                doneCount: audit.resolvedCount,
                totalCount: audit.highWaterTotal,
                failedCount: audit.failedCount,
                skippedCount: audit.unconfirmedSkippedCount,
                droppedCount: audit.droppedCount,
                autoBlockCount: audit.autoBlockCount,
                isGateViolated: audit.isGateViolated,
                unfinishedTitles: unresolvedTitles,
                customFollowUpPrompt: audit.followUpPrompt
            )
        }
        guard let steps = wave.planSteps, !steps.isEmpty else {
            return nil
        }
        let notDone = steps.filter { !$0.isDone }
        guard !notDone.isEmpty else { return nil }
        let doneCount = steps.filter(\.isDone).count
        let failedCount = notDone.filter(\.isFailed).count
        let skippedCount = notDone.filter(\.isSkipped).count
        let titles = notDone.map { step in
            let t = step.title.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? "未命名步骤" : t
        }
        return IncompletePlanSummary(
            doneCount: doneCount,
            totalCount: steps.count,
            failedCount: failedCount,
            skippedCount: skippedCount,
            unfinishedTitles: titles
        )
    }

    private var incompletePlanSummary: IncompletePlanSummary? {
        Self.resolveIncompletePlanSummary(for: wave, kind: statusKind)
    }

    static func hasSettledDeliveryReceipt(
        for wave: WorkWave,
        kind: WaveStatusKind? = nil,
        activeDeliveryReceipt: DeliveryReceipt?,
        trimmedHandoffSummary: String?,
        hasVisibleCheckpointAction: Bool
    ) -> Bool {
        let resolvedKind = kind ?? resolveStatusKind(for: wave)
        let hasIncompletePlan = resolveIncompletePlanSummary(for: wave, kind: resolvedKind) != nil
        return !wave.isRunning
            && resolvedKind != .stalled
            && (activeDeliveryReceipt != nil || trimmedHandoffSummary != nil || hasVisibleCheckpointAction || hasIncompletePlan)
    }

    private var hasSettledDeliveryReceipt: Bool {
        Self.hasSettledDeliveryReceipt(
            for: wave,
            kind: statusKind,
            activeDeliveryReceipt: activeDeliveryReceipt,
            trimmedHandoffSummary: trimmedHandoffSummary,
            hasVisibleCheckpointAction: hasVisibleCheckpointAction
        )
    }

    private func shouldEmbedDeliveryReceiptInHeader(headlineText: String?) -> Bool {
        !isLiveHeaderState
            && hasSettledDeliveryReceipt
            && headlineText == nil
    }

    /// 纯函数判定已结束波次摘要是否适合内嵌单行头部：仅当原始文本无换行、清洗模板后 ≤ 24 字且不与主标题/子任务态重复时才内嵌，
    /// 否则返回 nil 放行下方 `WaveConclusionSection` 完整呈现，避免 340pt 头部硬截断。
    static func settledHeaderSummaryCandidate(
        rawSummary: String,
        headlineText: String?,
        hasSubtasks: Bool
    ) -> String? {
        let trimmedRaw = rawSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedRaw.contains("\n"), !trimmedRaw.contains("\r") else { return nil }
        guard let summary = readableWaveText(trimmedRaw) else { return nil }
        guard summary.count <= 24 else { return nil }
        let prompt = headlineText ?? ""
        guard !isDuplicateText(summary, of: prompt) else { return nil }
        if hasSubtasks && (summary.contains("子任务并行") || summary.contains("子任务已完成")) {
            return nil
        }
        return summary
    }

    private var resolvedSettledHeaderSummary: String? {
        guard !wave.isRunning, !Self.shouldShowStatusTextLabel(for: statusKind) else { return nil }
        let hasSubtasks = (wave.topology?.nodes.count ?? 0) >= 2
            || wave.mode == .parallelWave
            || !(wave.subagents ?? []).isEmpty
        return Self.settledHeaderSummaryCandidate(
            rawSummary: wave.summary,
            headlineText: primaryHeadlineText,
            hasSubtasks: hasSubtasks
        )
    }

    @ViewBuilder
    private func waveSubtasksSectionView(
        conflictingSessionIds: Set<String>,
        useSchemeAMatteTile: Bool = false
    ) -> some View {
        WaveSubtasksSection(
            wave: wave,
            conflictingSessionIds: conflictingSessionIds,
            overrideExpanded: $subtasksExpandedOverride,
            onCopyRemediation: { prompt in
                store.copyToClipboard(prompt, toast: "节点纠偏指令已复制 ✓")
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
            },
            onOpenTopologyDrilldown: { focusNodeId in
                withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                    topologyFocusNodeId = focusNodeId
                    isShowingTopologyDrilldown = true
                }
            },
            useSchemeAMatteTile: useSchemeAMatteTile
        )
    }

    @ViewBuilder
    private func deliveryReceiptStrip(
        embeddedInHeader: Bool,
        precomputedDiffInspection: WaveDiffInspectionContext? = nil
    ) -> some View {
        if hasSettledDeliveryReceipt {
            let changes = sourceChanges

            let verifiedPass = activeDeliveryReceipt?.isVerifiedPass == true
            let hasHighSilentRisk = wave.silentRisk?.hasHighRisk == true
            let hasBlockingSilentRisk = wave.silentRisk?.hasBlockingSubstantiveRisk(verifiedPass: verifiedPass) == true
            let isNonCodeOnly = Self.isNonCodeOnlyReceipt(activeDeliveryReceipt, filteredChanges: changes)
                || (activeDeliveryReceipt == nil && !changes.isEmpty && changes.allSatisfy(\.isDataOrDocCategory))
            let isConfigOnly = !isNonCodeOnly
                && !changes.isEmpty
                && changes.allSatisfy(\.isHighImpactConfigCategory)
            let useExternalRework = Self.shouldShowSettledExternalTaskReworkTrigger(for: wave)
            let rawFollowUpPrompt = activeDeliveryReceipt?.followUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
            let hasActionableFollowUp = activeDeliveryReceipt != nil
                && !isNonCodeOnly
                && (activeDeliveryReceipt?.isUnverifiedMutation == true
                    || activeDeliveryReceipt?.isFailingExit == true
                    || activeDeliveryReceipt?.hasUncoveredStacks == true)
                && rawFollowUpPrompt?.isEmpty == false
            let riskFixPrompt: String? = {
                guard hasBlockingSilentRisk,
                      let findings = wave.silentRisk?.findings else { return nil }
                let effectiveFindings = verifiedPass
                    ? findings.filter { !$0.isUnverifiedOnlyCode && !$0.isAdvisoryBuildConfigOnly }
                    : findings
                guard let baseFix = SilentRiskFixPromptBuilder.build(
                    findings: effectiveFindings,
                    waveTitle: wave.title
                ) else { return nil }
                if hasActionableFollowUp, let followUp = rawFollowUpPrompt, !followUp.isEmpty {
                    return "\(baseFix)\n\n同时补充完成以下验收：\n\(followUp)"
                }
                return baseFix
            }()
            let useSoftInjectAction = Self.resolvePreferredDeliveryAction(
                for: wave,
                useExternalRework: useExternalRework
            ) == "soft_inject"
            let mergedRiskFixLabel: String? = {
                guard riskFixPrompt != nil else { return nil }
                if useSoftInjectAction {
                    return "静默修复"
                }
                if useExternalRework {
                    return "写评论修隐患…"
                }
                return hasActionableFollowUp ? "复制修复与验收" : "复制修复指令"
            }()
            let incompletePlan = incompletePlanSummary
            let baseFollowUpLabel = Self.resolveFollowUpActionLabel(
                receipt: activeDeliveryReceipt,
                silentRisk: wave.silentRisk,
                policyViolations: wave.policyViolations,
                useExternalRework: useExternalRework,
                useSoftInject: useSoftInjectAction
            )
            let followUpLabel: String = {
                if !hasActionableFollowUp && incompletePlan != nil {
                    if useSoftInjectAction { return "静默追问" }
                    return useExternalRework ? "写评论追问…" : "复制追问"
                }
                return baseFollowUpLabel
            }()
            let isPureVerifyFollowUp = followUpLabel == "写评论补跑…" || followUpLabel == "复制补跑验证" || followUpLabel == "静默补跑验证"
            let hasMutationsOrNeedsHandoff = !changes.isEmpty
                || (activeDeliveryReceipt?.mutatedSourceFiles ?? 0) > 0
                || (activeDeliveryReceipt?.mutatedNonCodeFiles ?? 0) > 0
                || activeDeliveryReceipt?.isUnverifiedMutation == true
                || activeDeliveryReceipt?.isFailingExit == true
                || activeDeliveryReceipt?.hasUncoveredStacks == true
                || trimmedHandoffSummary != nil
            let handoffMarker: String? = isShowingSettledHygieneCallout
                ? nil
                : (hasMutationsOrNeedsHandoff
                    ? (trimmedHandoffSummary ?? "ready")
                    : trimmedHandoffSummary)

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
            let canToggleDiff = (precomputedDiffInspection ?? computeWaveDiffInspectionContext(
                workspaceCwd: workspaceCwd,
                changes: changes
            )).canOpenDiff
            let shouldSuppressEmptyExternalStrip = !embeddedInHeader
                && activeDeliveryReceipt == nil
                && !hasVisibleCheckpointAction
                && incompletePlan == nil
                && useExternalRework
                && !canToggleDiff

            if !shouldSuppressEmptyExternalStrip {
                DeliveryReceiptStrip(
                receipt: activeDeliveryReceipt,
                handoffSummary: useExternalRework ? nil : handoffMarker,
                lineDelta: nil,
                changedFileCount: changes.count,
                isNonCodeOnly: isNonCodeOnly,
                isConfigOnly: isConfigOnly,
                isDiffActive: false,
                onToggleDiff: canToggleDiff ? {
                    let waveCommands = Self.extractCommandTexts(from: wave)
                    let waveReferencedRepoRoots = Self.resolveExtraRepoRoots(
                        for: wave,
                        workspaceCwd: workspaceCwd,
                        commands: waveCommands
                    )
                    openWaveDiffWindow(
                        initialSelectedPath: diffTargetPath,
                        changes: changes,
                        workspaceCwd: workspaceCwd,
                        extraRepoRoots: waveReferencedRepoRoots
                    )
                } : nil,
                onCopyFollowUp: { prompt in
                    if useSoftInjectAction && !workspaceCwd.isEmpty {
                        store.enqueueHeadlessSteering(
                            cwd: workspaceCwd,
                            sessionId: steeringSessionId,
                            mode: .softInject,
                            message: prompt,
                            onResult: { ok in
                                if ok {
                                    store.showToast("已排队待下步自动注入 ✓")
                                }
                            }
                        )
                    } else if useExternalRework {
                        openFollowUpComment(prefill: prompt)
                    } else {
                        let toast = isPureVerifyFollowUp ? "补跑验证指令已复制 ✓" : "追问指令已复制 ✓"
                        store.copyToClipboard(prompt, toast: toast)
                    }
                },
                followUpActionLabel: followUpLabel,
                followUpActionIcon: useExternalRework ? "arrow.uturn.forward" : "",
                followUpActionHelp: useExternalRework
                    ? (isPureVerifyFollowUp
                        ? "展开评论框并预填补跑验证说明，发送后将发表到 \(externalTaskProviderName) 任务并唤醒 AI 补跑验证"
                        : "展开评论框并预填追问内容，发送后将发表到 \(externalTaskProviderName) 任务并唤醒 AI 返工")
                    : (isPureVerifyFollowUp ? "复制补跑验证指令，直接粘给 Agent 补跑编译或测试" : nil),
                onCopyHandoff: useExternalRework ? nil : { _ in
                    let handoff = CrossAgentHandoffBuilder.build(
                        wave: wave,
                        workspace: owningWorkspace,
                        sessions: store.sessions
                    )
                    store.copyToClipboard(handoff, toast: "接力摘要已复制 ✓")
                },
                onAcknowledge: nil,
                hasSilentRisk: hasBlockingSilentRisk || (!verifiedPass && wave.silentRisk?.hasFindings == true),
                hasHighSilentRisk: hasHighSilentRisk,
                hasSubstantiveSilentRisk: hasBlockingSilentRisk,
                riskFixLabel: mergedRiskFixLabel,
                onRiskFix: riskFixPrompt.map { prompt in
                    {
                        if useExternalRework {
                            openFollowUpComment(prefill: prompt)
                        } else {
                            let toast = hasActionableFollowUp ? "修复与验收指令已复制 ✓" : "代码隐患修复指令已复制 ✓"
                            store.copyToClipboard(prompt, toast: toast)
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
                        reason: Self.rollbackReason(for: wave),
                        onResult: { _ in }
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
                onPreviewAnchorDiff: canTriggerCheckpoint ? { anchor in
                    let projectName = (owningWorkspace?.projectName ?? store.selectedWorkspace?.projectName ?? "")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    store.openFlightAnchorDiffPreview(
                        cwd: workspaceCwd,
                        projectName: projectName,
                        anchor: anchor
                    )
                } : nil,
                onConfirmingRollbackChange: { confirming in
                    isConfirmingRollbackOverlay = confirming
                },
                incompletePlanHeadline: incompletePlan?.headline,
                incompletePlanDetail: incompletePlan?.detailLine,
                incompletePlanFollowUpPrompt: incompletePlan?.followUpPrompt,
                incompletePlanHasFailed: (incompletePlan?.failedCount ?? 0) > 0,
                incompletePlanIsGateViolated: incompletePlan?.isGateViolated == true,
                onWaiveChecklist: (incompletePlan?.isGateViolated == true && !wave.primarySessionId.isEmpty) ? {
                    store.waiveChecklist(
                        sessionId: wave.primarySessionId,
                        waveId: wave.id,
                        waiveAll: true
                    )
                    store.acknowledgeCompletedWave(waveId: wave.id)
                } : nil,
                embeddedInHeader: embeddedInHeader,
                headerDurationText: embeddedInHeader ? wave.durationSeconds.map(compactDurationText) : nil,
                headerTrailingView: embeddedInHeader ? AnyView(trailingHeaderActionControls) : nil
            )
            }
        }
    }

    /// 合并波次元数据中记录的 `referencedRepoRoots` 与从执行命令解析出的本地 Git 仓库路径（去重保序）。
    static func resolveExtraRepoRoots(
        for wave: WorkWave,
        workspaceCwd: String,
        commands: [String]? = nil
    ) -> [String] {
        mergeExtraRepoRoots(
            for: wave,
            workspaceCwd: workspaceCwd,
            commands: commands,
            mutatingOnly: false
        )
    }

    /// 供 `[看 Diff]` 入口显隐判断使用：仅从命令中提取带真实写入信号的外部 Git 仓库路径，避免纯只读跨仓查询误显空 Diff 按钮。
    static func resolveExtraRepoRootsForDiffButton(
        for wave: WorkWave,
        workspaceCwd: String,
        commands: [String]? = nil
    ) -> [String] {
        mergeExtraRepoRoots(
            for: wave,
            workspaceCwd: workspaceCwd,
            commands: commands,
            mutatingOnly: true
        )
    }

    private static func mergeUniqueCanonicalRepoRoots(base: [String], extra: [String]) -> [String] {
        var merged: [String] = []
        var seen: Set<String> = []

        for raw in base + extra {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let canon = FileDiffReader.canonicalizePath(trimmed)
            let key = canon.isEmpty ? trimmed : canon
            if seen.insert(key).inserted {
                merged.append(canon.isEmpty ? trimmed : canon)
            }
        }
        return merged
    }

    private static func mergeExtraRepoRoots(
        for wave: WorkWave,
        workspaceCwd: String,
        commands: [String]?,
        mutatingOnly: Bool
    ) -> [String] {
        let resolvedCommands = commands ?? extractCommandTexts(from: wave)
        let fromCommands = FileDiffReader.extractReferencedLocalRepoDirs(
            from: resolvedCommands,
            baseCwd: workspaceCwd,
            mutatingOnly: mutatingOnly
        )
        return mergeUniqueCanonicalRepoRoots(
            base: wave.referencedRepoRoots ?? [],
            extra: fromCommands
        )
    }

    static func extractCommandTexts(from wave: WorkWave) -> [String] {
        var commands: [String] = []
        for step in wave.timeline ?? [] {
            if let detail = step.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
                commands.append(detail)
            }
            let label = step.label.trimmingCharacters(in: .whitespacesAndNewlines)
            if !label.isEmpty {
                commands.append(label)
            }
        }
        if let blocked = wave.deliveryReceipt?.sandboxBlockedCommand?.trimmingCharacters(in: .whitespacesAndNewlines),
           !blocked.isEmpty {
            commands.append(blocked)
        }
        return commands
    }

    static func commandsSuggestFileMutation(_ commands: [String]) -> Bool {
        let mutationTokens = [
            "python3 ", "python ", "sed -i", "perl -i", "tee ", "git apply", "patch ", "node -e", "cat <<",
        ]
        for raw in commands {
            let lowered = raw.lowercased()
            if mutationTokens.contains(where: { lowered.contains($0) }) {
                return true
            }
            if lowered.contains(" >> ") {
                return true
            }
            if let range = lowered.range(of: #"(?<![-=])>\s*(?!/dev/null|&)"#, options: .regularExpression),
               !range.isEmpty {
                return true
            }
        }
        return false
    }

    static func canToggleWaveDiff(
        workspaceCwd: String,
        changes: [FileChangeSummary],
        targetRepo: String? = nil,
        receipt: DeliveryReceipt? = nil,
        extraRepoRoots: [String] = [],
        commands: [String] = [],
        precomputedMutatingRepos: [String]? = nil,
        precomputedMentionedRepos: [String]? = nil
    ) -> Bool {
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return false }
        let nonTempChanges = changes.filter { !WaveCodeChangesSection.isTemporaryPath($0.path) }
        if nonTempChanges.contains(where: { FileDiffReader.isInspectableLocalChangePath($0.path, workspaceCwd: trimmedCwd) }) {
            return true
        }
        guard !extraRepoRoots.isEmpty else { return false }

        let hasExternalWriteSignal: Bool = {
            if (receipt?.mutatedSourceFiles ?? 0) > 0 {
                return true
            }
            if !commands.isEmpty {
                let mutatingRepos = precomputedMutatingRepos ?? FileDiffReader.extractReferencedLocalRepoDirs(
                    from: commands,
                    baseCwd: trimmedCwd,
                    mutatingOnly: true
                )
                if !mutatingRepos.isEmpty {
                    let normalizedExtraRoots = Set(extraRepoRoots.compactMap { raw -> String? in
                        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return nil }
                        let canon = FileDiffReader.canonicalizePath(trimmed)
                        let path = canon.isEmpty ? trimmed : canon
                        return FileDiffReader.nearestGitAncestorDir(for: path) ?? path
                    })
                    if mutatingRepos.contains(where: { repo in
                        let canon = FileDiffReader.canonicalizePath(repo)
                        let path = canon.isEmpty ? repo : canon
                        return normalizedExtraRoots.contains(FileDiffReader.nearestGitAncestorDir(for: path) ?? path)
                    }) {
                        return true
                    }
                }
                let mentionedRepos = precomputedMentionedRepos ?? FileDiffReader.extractReferencedLocalRepoDirs(
                    from: commands,
                    baseCwd: trimmedCwd,
                    mutatingOnly: false
                )
                if mentionedRepos.isEmpty && commandsSuggestFileMutation(commands) {
                    return true
                }
                return false
            }
            return changes.isEmpty && (receipt?.mutatedNonCodeFiles ?? 0) > 0
        }()
        guard hasExternalWriteSignal else { return false }

        return FileDiffReader.hasInspectableWaveDiff(
            workspaceCwd: trimmedCwd,
            changes: [],
            targetRepo: targetRepo,
            extraRepoRoots: extraRepoRoots
        )
    }

    private func openWaveDiffWindow(
        initialSelectedPath: String?,
        changes: [FileChangeSummary],
        workspaceCwd: String,
        extraRepoRoots: [String]? = nil
    ) {
        let trimmedCwd = workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return }

        let resolvedExtraRepos = extraRepoRoots
            ?? Self.resolveExtraRepoRoots(for: wave, workspaceCwd: trimmedCwd)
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
            targetRepo: wave.externalTask?.targetRepo,
            extraRepoRoots: resolvedExtraRepos,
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
                let useExternalRework = Self.shouldShowSettledExternalTaskReworkTrigger(for: wave)
                let showRetryAction = !useExternalRework && Self.shouldShowStopAttributionRetryAction(
                    attr,
                    isAntigravityWave: isAntigravityWave
                )
                CompactAlertStrip(
                    reason: reason,
                    isCritical: attr.isRed && !attr.isCompletedBeforeStop,
                    steeringPrompt: useExternalRework ? nil : prompt,
                    onCopy: { prompt in
                        store.copyToClipboard(prompt, toast: Self.stopAttributionCopyToast(for: attr))
                    },
                    actionLabel: useExternalRework ? "写评论返工…" : (showRetryAction ? "去窗口重试" : nil),
                    actionIcon: useExternalRework ? "arrow.uturn.forward" : "arrow.up.forward.app",
                    actionHelp: useExternalRework ? "将返工说明填入底部评论框，确认后发表到 \(externalTaskProviderName) 任务并唤醒 AI 重跑" : nil,
                    onAction: useExternalRework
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

    static func shouldRouteRunningAlertToDockSteering(
        isRunning: Bool,
        supportsLiveSteering: Bool
    ) -> Bool {
        isRunning && supportsLiveSteering
    }

    @ViewBuilder
    private var unifiedRunningAlertPanel: some View {
        let items = unifiedRunningAlertEntries
        if !items.isEmpty {
            let canPrefillDockSteering = Self.shouldRouteRunningAlertToDockSteering(
                isRunning: wave.isRunning,
                supportsLiveSteering: wave.supportsLiveSteering
            )
            let useExternalRework = !canPrefillDockSteering && Self.shouldShowSettledExternalTaskReworkTrigger(for: wave)
            let stalledTarget = activeStalledCommandAlertTarget
            let isCalmObservationOnly = stalledTarget != nil && !items.contains(where: \.isRed)
            let projectCwd = owningWorkspace?.cwd
            UnifiedAlertPanel(
                entries: items,
                onCopyPrompt: { prompt in
                    if canPrefillDockSteering {
                        prefillBottomDockSteering(prompt)
                    } else if useExternalRework {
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
                actionLabelOverride: canPrefillDockSteering ? "填入纠偏" : (useExternalRework ? "写评论返工…" : nil),
                actionIconOverride: canPrefillDockSteering ? "square.and.pencil" : (useExternalRework ? "arrow.uturn.forward" : nil),
                actionHelpOverride: canPrefillDockSteering
                    ? "将纠偏指令填入底部输入框，编辑后按回车发送"
                    : (useExternalRework ? "将返工说明填入底部评论框，确认后发表到 \(externalTaskProviderName) 任务并唤醒 AI 重跑" : nil),
                onSuppressNormal: stalledTarget.map { target in
                    {
                        store.suppressCommandSloAlert(
                            sessionId: target.sessionId,
                            commandKey: target.commandKey,
                            projectCwd: projectCwd,
                            mode: .snooze24h
                        )
                    }
                },
                onWhitelistCommand: stalledTarget.map { target in
                    {
                        store.suppressCommandSloAlert(
                            sessionId: target.sessionId,
                            commandKey: target.commandKey,
                            projectCwd: projectCwd,
                            mode: .whitelistProject
                        )
                    }
                },
                isCalmObservationOnly: isCalmObservationOnly
            )
        }
    }

    static func shouldShowSettledHygieneCallout(
        wave: WorkWave,
        isFocusCard: Bool,
        coldCacheAlertEnabled: Bool,
        isSnoozed: Bool
    ) -> Bool {
        // 运行中彻底闭嘴；无头托管任务无本地窗口供粘贴摘要，不展示换窗/压缩卡片。
        guard !wave.isRunning,
              !wave.isHeadlessOrchestrated,
              isFocusCard,
              !isSnoozed,
              let hygiene = wave.sessionHygiene else {
            return false
        }
        let decision = SessionHygieneRolloverCopy.resolvedDecision(
            for: hygiene,
            isRunning: false,
            isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
            coldCacheAlertEnabled: coldCacheAlertEnabled
        )
        if decision.primaryReasonCode == .idleCacheCold && !coldCacheAlertEnabled {
            return false
        }
        return decision.surfaces.settledCardCallout
    }

    private var isShowingSettledHygieneCallout: Bool {
        guard let hygiene = wave.sessionHygiene else { return false }
        let isSnoozed = store.isSessionHygieneSnoozed(for: hygiene)
        return Self.shouldShowSettledHygieneCallout(
            wave: wave,
            isFocusCard: isFocusCard,
            coldCacheAlertEnabled: store.coldCacheAlertEnabled,
            isSnoozed: isSnoozed
        )
    }

    /// 极简结论短语：直接回答「该 /compact 还是开新会话」，不重复展示卡片头已有的水位百分比。
    static func settledHygieneStripVerdict(for decision: SessionHygieneDecision) -> String {
        if decision.recommendedAction == .compact {
            return "建议 /compact"
        }
        if decision.primaryReasonCode == .idleCacheCold {
            return "缓存已冷 · 建议开新会话"
        }
        return "建议开新会话"
    }

    struct SettledCacheWarmthCalloutModel: Equatable, Sendable {
        enum DotTone: Equatable, Sendable {
            case sky
            case muted
        }

        let sessionId: String
        let label: String
        let trailingMutedTag: String?
        let actionTitle: String?
        let dotTone: DotTone
    }

    static func formatCacheWarmthRemaining(_ remainingMs: Int?) -> String {
        guard let remainingMs, remainingMs > 0 else {
            return "即将"
        }
        let totalSeconds = max(1, Int(ceil(Double(remainingMs) / 1000.0)))
        if totalSeconds >= 60 {
            let minutes = totalSeconds / 60
            let seconds = totalSeconds % 60
            if seconds == 0 {
                return "\(minutes)分"
            }
            return "\(minutes)分\(seconds)秒"
        }
        return "\(totalSeconds)秒"
    }

    static func settledCacheWarmthCalloutModel(
        wave: WorkWave,
        isFocusCard: Bool,
        coldCacheAlertEnabled: Bool,
        cacheKeepaliveEnabled: Bool,
        isSnoozed: Bool,
        isLocallyPaused: Bool = false
    ) -> SettledCacheWarmthCalloutModel? {
        guard !wave.isRunning,
              !wave.isHeadlessOrchestrated,
              isFocusCard,
              !isSnoozed,
              !shouldShowSettledHygieneCallout(
                  wave: wave,
                  isFocusCard: isFocusCard,
                  coldCacheAlertEnabled: coldCacheAlertEnabled,
                  isSnoozed: isSnoozed
              ),
              let hygiene = wave.sessionHygiene,
              let warmth = hygiene.cacheWarmth else {
            return nil
        }

        let isCooling = warmth.state == .cooling
        let isWithinArmedWindow = (warmth.keepaliveStatus == .pinging || warmth.keepaliveStatus == .armed)
            && (warmth.remainingMs.map { $0 <= 90_000 } ?? false)
        guard isCooling || isWithinArmedWindow else { return nil }
        guard coldCacheAlertEnabled || cacheKeepaliveEnabled else { return nil }

        let formattedRemaining = formatCacheWarmthRemaining(warmth.remainingMs)

        if (warmth.keepaliveStatus == .pausedGuard && warmth.guardReason == "session_paused")
            || (isLocallyPaused && (warmth.keepaliveStatus == .armed || warmth.keepaliveStatus == .pinging)) {
            return SettledCacheWarmthCalloutModel(
                sessionId: hygiene.sessionId,
                label: "已暂停保活 · \(formattedRemaining) 后变冷",
                trailingMutedTag: nil,
                actionTitle: "恢复",
                dotTone: .muted
            )
        }

        if warmth.keepaliveStatus == .armed || warmth.keepaliveStatus == .pinging {
            let label = warmth.keepalivePingCount == 0
                ? "准备续温 · \(formattedRemaining)"
                : "缓存保活中 · \(warmth.keepalivePingCount)/\(warmth.keepaliveMaxPings) 次"
            return SettledCacheWarmthCalloutModel(
                sessionId: hygiene.sessionId,
                label: label,
                trailingMutedTag: nil,
                actionTitle: "暂停",
                dotTone: .sky
            )
        }

        if warmth.keepaliveStatus == .alertOnly || warmth.keepaliveStatus == .off {
            guard coldCacheAlertEnabled else { return nil }
            let trailingTag = (warmth.capability == .alertOnly && cacheKeepaliveEnabled)
                ? (warmth.guardReason == "sidecar_unavailable" ? "Sidecar 未就绪" : "当前客户端仅提醒")
                : nil
            return SettledCacheWarmthCalloutModel(
                sessionId: hygiene.sessionId,
                label: "缓存约 \(formattedRemaining) 后变冷",
                trailingMutedTag: trailingTag,
                actionTitle: nil,
                dotTone: .muted
            )
        }

        return nil
    }

    private var activeSettledCacheWarmthCalloutModel: SettledCacheWarmthCalloutModel? {
        guard let hygiene = wave.sessionHygiene else { return nil }
        let isSnoozed = store.isSessionHygieneSnoozed(for: hygiene)
        return Self.settledCacheWarmthCalloutModel(
            wave: wave,
            isFocusCard: isFocusCard,
            coldCacheAlertEnabled: store.coldCacheAlertEnabled,
            cacheKeepaliveEnabled: store.cacheKeepaliveEnabled,
            isSnoozed: isSnoozed,
            isLocallyPaused: store.pausedKeepaliveSessionIds.contains(hygiene.sessionId)
        )
    }

    /// 极简收口建议单行条：仅直出「compact / 开新会话」二选一核心动作与轻量忽略 `×`；
    /// 冗余水位明细、依据表、目录跳转、临时文件清理与误报反馈全部按需收进可展开抽屉。
    /// 若无更高优先级体检条且命中缓存冷却/保活窗口，则复用同一单槽位展示克制的缓存保活提示。
    @ViewBuilder
    private var sessionHygieneSettledCallout: some View {
        if isShowingSettledHygieneCallout,
           let hygiene = wave.sessionHygiene {
            let decision = SessionHygieneRolloverCopy.resolvedDecision(
                for: hygiene,
                isRunning: false,
                isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
                coldCacheAlertEnabled: store.coldCacheAlertEnabled
            )
            let copy = SessionHygieneRolloverCopy.resolve(
                for: hygiene,
                isRunning: false,
                isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
                coldCacheAlertEnabled: store.coldCacheAlertEnabled
            )
            let inspectPath = hygiene.inspectPath?.trimmingCharacters(in: .whitespacesAndNewlines)
            let trashablePaths = trashableTempPaths(for: hygiene)
            let trimmedTraceId = hygiene.traceId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let traceId = (trimmedTraceId?.isEmpty == false) ? trimmedTraceId : nil
            let evidenceKey = traceId ?? hygiene.sessionId
            let isExpanded = expandedHygieneEvidenceKey == evidenceKey

            let isUrgent = decision.severity == .urgent
            let isCompactPrimary = decision.recommendedAction == .compact
            let verdictTitle = Self.settledHygieneStripVerdict(for: decision)
            let accentColor: Color = {
                if isUrgent { return PulsePalette.coral }
                if isCompactPrimary || decision.severity == .gentle { return PulsePalette.sky }
                return PulsePalette.warn
            }()
            let borderTint: Color = {
                if isUrgent { return PulsePalette.coral.opacity(0.24) }
                return Color.white.opacity(0.08)
            }()
            let surfaceFill: Color = isUrgent
                ? PulsePalette.coral.opacity(0.06)
                : PulsePalette.silkElevatedFill
            let primaryFill: Color = isUrgent
                ? PulsePalette.coral.opacity(0.24)
                : Color.white.opacity(0.14)
            let primaryHoverFill: Color = isUrgent
                ? PulsePalette.coral.opacity(0.34)
                : Color.white.opacity(0.22)
            let primaryForeground = PulsePalette.primaryText
            let primaryIcon = isCompactPrimary ? "text.badge.minus" : "plus.square.on.square"

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 6) {
                    Button {
                        let willExpand = !isExpanded
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            expandedHygieneEvidenceKey = willExpand ? evidenceKey : nil
                        }
                        if willExpand, let traceId, store.immuneTraceDetails[traceId] == nil {
                            store.fetchImmuneTraceDetail(traceId: traceId)
                        }
                    } label: {
                        HStack(alignment: .center, spacing: 6) {
                            Circle()
                                .fill(accentColor)
                                .frame(width: 5.5, height: 5.5)

                            Text(verdictTitle)
                                .font(NotchTypography.rowSecondaryStrong)
                                .foregroundStyle(PulsePalette.primaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)

                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundStyle(PulsePalette.metaText)
                        }
                        .frame(height: 22)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(sessionHygieneTooltip(hygiene, decision: decision))

                    Spacer(minLength: 6)

                    HygieneMicroActionButton(
                        icon: primaryIcon,
                        title: copy.primaryActionTitle,
                        foreground: primaryForeground,
                        fill: primaryFill,
                        hoverFill: primaryHoverFill,
                        helpText: copy.metricsLine
                    ) {
                        if isCompactPrimary {
                            store.copyToClipboard("/compact", toast: copy.copiedToast)
                        } else {
                            let handoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
                                wave: wave,
                                workspace: owningWorkspace,
                                hygiene: hygiene,
                                sessions: store.sessions
                            )
                            store.copyToClipboard(handoff, toast: copy.handoffCopiedToast)
                            if decision.primaryReasonCode == .idleCacheCold {
                                store.recordColdCacheHandoff(wave: wave, hygiene: hygiene)
                            }
                        }
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.acknowledgeSessionHygieneAction(hygiene: hygiene)
                        }
                    }

                    if copy.secondaryHandoffTitle != nil {
                        let secondaryCopiesCompact = !isCompactPrimary
                        Button {
                            if secondaryCopiesCompact {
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
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                store.acknowledgeSessionHygieneAction(hygiene: hygiene)
                            }
                        } label: {
                            Text(secondaryCopiesCompact ? "/compact" : "开新会话")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .padding(.horizontal, 5)
                                .frame(height: 22)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .fixedSize()
                        .help(
                            secondaryCopiesCompact
                                ? "复制 /compact 到剪贴板，尝试先压缩当前对话"
                                : "复制净身交接包到剪贴板，可直接新建对话窗口粘贴继续"
                        )
                    }

                    HygieneMicroIconButton(
                        systemName: "xmark",
                        size: 20,
                        tint: PulsePalette.metaText,
                        helpText: "本会话忽略（压缩上下文后自动恢复检测）"
                    ) {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.snoozeSessionHygiene(
                                sessionId: hygiene.sessionId,
                                currentTurnCount: hygiene.turnCount,
                                compactionCount: hygiene.compactionCount,
                                mode: "session",
                                contextFillRatio: hygiene.contextFillRatio,
                                traceId: traceId,
                                severity: decision.severity
                            )
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isExpanded {
                    sessionHygieneEvidenceDrawer(
                        evidenceLines: copy.evidenceLines,
                        traceId: traceId,
                        hygiene: hygiene,
                        explanation: copy.metricsLine,
                        inspectPath: inspectPath,
                        trashablePaths: trashablePaths
                    )
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(surfaceFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(borderTint, lineWidth: 0.5)
            )
        } else if let warmthModel = activeSettledCacheWarmthCalloutModel {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(warmthModel.dotTone == .sky ? PulsePalette.sky : PulsePalette.metaText)
                    .frame(width: 5.5, height: 5.5)

                Text(warmthModel.label)
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(warmthModel.dotTone == .sky ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 6)

                if let trailingMutedTag = warmthModel.trailingMutedTag {
                    Text(trailingMutedTag)
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize()
                }

                if let actionTitle = warmthModel.actionTitle {
                    Button {
                        store.toggleCacheKeepalivePause(sessionId: warmthModel.sessionId)
                    } label: {
                        Text(actionTitle)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.08))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .fixedSize()
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(PulsePalette.silkElevatedFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5)
            )
        }
    }

    @ViewBuilder
    private func sessionHygieneEvidenceDrawer(
        evidenceLines: [SessionHygieneEvidenceLine],
        traceId: String?,
        hygiene: SessionHygieneReport,
        explanation: String? = nil,
        inspectPath: String? = nil,
        trashablePaths: [String] = []
    ) -> some View {
        let detail = traceId.flatMap { store.immuneTraceDetails[$0] }
        let isLoading = traceId.map { store.loadingImmuneTraceIds.contains($0) } ?? false

        VStack(alignment: .leading, spacing: 6) {
            Hairline()

            if !evidenceLines.isEmpty {
                if let trimmedExplanation = explanation?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !trimmedExplanation.isEmpty {
                    Text(trimmedExplanation)
                        .font(NotchTypography.rowSecondaryRegular)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text("指标")
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text("当前值")
                            .frame(width: 112, alignment: .trailing)
                        Text("触发线")
                            .frame(width: 78, alignment: .trailing)
                    }
                    .font(NotchTypography.microBadge)
                    .foregroundStyle(PulsePalette.metaText)

                    ForEach(Array(evidenceLines.enumerated()), id: \.offset) { _, line in
                        HStack(spacing: 8) {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(line.triggered ? PulsePalette.sky : PulsePalette.tertiaryText)
                                    .frame(width: 4, height: 4)
                                Text(line.label)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            .foregroundStyle(line.triggered ? PulsePalette.bodyText : PulsePalette.secondaryText)
                            .frame(maxWidth: .infinity, alignment: .leading)

                            Text(line.current)
                                .monospacedDigit()
                                .foregroundStyle(line.triggered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                                .lineLimit(1)
                                .frame(width: 112, alignment: .trailing)

                            Text(line.threshold)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(1)
                                .frame(width: 78, alignment: .trailing)
                        }
                        .font(NotchTypography.rowSecondary)
                    }
                }
            } else if let detail,
                      !detail.evidence.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(detail.evidence.summary.trimmingCharacters(in: .whitespacesAndNewlines))
                    .font(NotchTypography.rowSecondaryRegular)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            } else if isLoading {
                Text("正在读取判定依据…")
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.metaText)
            } else if !hygiene.reasons.isEmpty {
                ForEach(Array(hygiene.reasons.prefix(3).enumerated()), id: \.offset) { _, reason in
                    let label = reason.label.trimmingCharacters(in: .whitespacesAndNewlines)
                    let detailText = reason.detail.trimmingCharacters(in: .whitespacesAndNewlines)
                    let line = [label, detailText].filter { !$0.isEmpty }.joined(separator: "：")
                    if !line.isEmpty {
                        Text(line)
                            .font(NotchTypography.rowSecondaryRegular)
                            .lineSpacing(2)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            } else if !hygiene.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(hygiene.summary)
                    .font(NotchTypography.rowSecondaryRegular)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // 抽屉底栏：低频辅助操作（带清晰文字说明，避免一级界面塞满裸图标）
            HStack(alignment: .center, spacing: 10) {
                if let inspectPath, !inspectPath.isEmpty {
                    Button {
                        store.revealSessionFootprintInFinder(path: inspectPath)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "folder")
                                .font(.system(size: 9.5, weight: .medium))
                            Text("打开目录")
                                .font(NotchTypography.rowSecondary)
                        }
                        .foregroundStyle(PulsePalette.metaText)
                        .frame(height: 20)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("在 Finder 中查看当前会话磁盘占用目录")
                }

                if !trashablePaths.isEmpty {
                    Button {
                        cleanTempFiles(for: hygiene, paths: trashablePaths)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "trash")
                                .font(.system(size: 9.5, weight: .medium))
                            Text("清理 \(trashablePaths.count) 项临时文件")
                                .font(NotchTypography.rowSecondary)
                        }
                        .foregroundStyle(PulsePalette.metaText)
                        .frame(height: 20)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(sessionTempTrashTooltip(for: hygiene, count: trashablePaths.count))
                }

                Spacer(minLength: 4)

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        store.markSessionHygieneFalsePositive(
                            sessionId: hygiene.sessionId,
                            traceId: traceId,
                            compactionCount: hygiene.compactionCount,
                            contextFillRatio: hygiene.contextFillRatio
                        )
                    }
                } label: {
                    Text("标记误报")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.metaText)
                        .frame(height: 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("标记为误报，立即永久静默当前会话全部水位提醒")
            }
            .padding(.top, 2)
        }
    }

    private func sessionHygieneTooltip(
        _ hygiene: SessionHygieneReport,
        decision: SessionHygieneDecision? = nil
    ) -> String {
        var lines: [String] = []
        if let decision {
            let title = decision.copy.cardTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            let explanation = decision.copy.explanation.trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty {
                lines.append(title)
            }
            if !explanation.isEmpty && explanation != title {
                lines.append(explanation)
            }
            for item in decision.copy.evidenceLines {
                lines.append("• \(item.label)：\(item.current)（触发线 \(item.threshold)）")
            }
            if !lines.isEmpty {
                return lines.joined(separator: "\n")
            }
        }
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
           store.isExpanded,
           store.pendingInteractions.isEmpty,
           !store.hasRecentlyRespondedInteraction(for: wave),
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
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkElevatedFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5)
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

    static func resolveCommandAlertTarget(
        guardrail: GuardrailAlert,
        wave: WorkWave,
        sessions: [LiveSessionSnapshot]
    ) -> (sessionId: String?, commandKey: String) {
        let explicitSession = guardrail.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSessionId: String? = {
            if let explicitSession, !explicitSession.isEmpty { return explicitSession }
            if let stalledWorker = wave.workers.first(where: { $0.liveState == .stalled }) {
                return stalledWorker.sessionId
            }
            if let runningWorker = wave.workers.first(where: \.isRunning) {
                return runningWorker.sessionId
            }
            let primary = wave.primarySessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            return primary.isEmpty ? nil : primary
        }()

        let explicitCommand = guardrail.commandKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let explicitCommand, !explicitCommand.isEmpty {
            return (resolvedSessionId, explicitCommand)
        }
        if let resolvedSessionId,
           let diagCmd = sessions.first(where: { $0.sessionId == resolvedSessionId })?
            .stalledDiagnosis?.commandKey.trimmingCharacters(in: .whitespacesAndNewlines),
           !diagCmd.isEmpty {
            return (resolvedSessionId, diagCmd)
        }
        if let stepLabel = wave.currentStepLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !stepLabel.isEmpty {
            return (resolvedSessionId, stepLabel)
        }
        let reasonFallback = guardrail.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return (resolvedSessionId, reasonFallback.isEmpty ? "command" : reasonFallback)
    }

    private var activeStalledCommandAlertTarget: (sessionId: String?, commandKey: String)? {
        guard Self.shouldShowUnifiedRunningAlerts(for: wave, kind: statusKind),
              let guardrail = wave.activeGuardrail,
              guardrail.code == "stalled",
              !hasPendingInteractionForCurrentWorkspace else {
            return nil
        }
        let target = Self.resolveCommandAlertTarget(guardrail: guardrail, wave: wave, sessions: store.sessions)
        guard !store.isCommandAlertLocallyDismissed(sessionId: target.sessionId, commandKey: target.commandKey) else {
            return nil
        }
        return target
    }

    static func resolveStalledAlertPresentation(
        guardrail: GuardrailAlert,
        wave: WorkWave,
        reason: String
    ) -> (badge: String, location: String?) {
        let isSingleCoreHighCpu = reason.contains("单核") || reason.contains("单线程")
        let isSuspendedOrZombie = reason.contains("暂停") || reason.contains("SIGSTOP") || reason.contains("僵尸")
        let isZeroCpu = reason.contains("零 CPU")
            || reason.contains("CPU 0%")
            || reason.contains("0% CPU")
        let isCpuSpin = !isZeroCpu && (
            isSingleCoreHighCpu
            || reason.contains("死循环")
            || reason.contains("空转")
            || reason.contains("满载")
            || reason.contains("高占用")
        )
        let isCommandStall = reason.contains("已跑 ")
            || reason.contains("调用命令")
            || reason.contains("运行 ")
            || isSingleCoreHighCpu
            || isSuspendedOrZombie
            || isZeroCpu
        let trimmedHint = guardrail.actionHint?.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitHint = (trimmedHint?.isEmpty == false) ? trimmedHint : nil

        if !guardrail.isRed {
            if isSingleCoreHighCpu {
                return ("单核高占用", explicitHint ?? "单线程满载 · 若属正常重计算可点「正常，别提醒」")
            }
            if isCommandStall {
                return ("耗时偏长", explicitHint ?? "耗时较平时偏长 · 若属正常任务可点忽略")
            }
            return ("进展偏慢", explicitHint ?? "暂无需介入")
        }

        let badge = isSuspendedOrZombie ? "命令已挂起" : (isCommandStall ? "命令卡住" : "响应停滞")
        if isCommandStall && wave.isHeadlessOrchestrated {
            let canLiveSteer = shouldShowUnifiedLiveSteeringTriggers(for: wave)
            if !canLiveSteer, isCpuSpin, let explicitHint {
                return (badge, explicitHint)
            }
            let location: String
            if canLiveSteer {
                location = isCpuSpin
                    ? "单核持续满载 · 可直接在底部插话纠偏或点「暂停」"
                    : "疑似死锁或外部无响应 · 可直接在底部插话纠偏或点「暂停」"
            } else {
                location = isCpuSpin
                    ? "单核持续满载，可在底部写评论返工唤醒重跑"
                    : "命令疑似挂起，可在底部写评论返工唤醒重跑"
            }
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
            if isCpuSpin {
                let location = reason.contains("子任务")
                    ? "子任务单核持续满载 · 如非预期计算可发给主控中止或重派"
                    : "单核持续满载 · 如非预期计算可切回宿主窗口停止该步"
                return (badge, location)
            }
            let location = reason.contains("子任务")
                ? "子任务疑似死挂 · 复制止损指令发给主控中止或重派"
                : "疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏"
            return (badge, location)
        }
        if isCpuSpin {
            return (badge, "单核持续满载 · 如非预期计算可切终端按 Esc 中断")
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

    static func shouldShowUnifiedRunningAlerts(for wave: WorkWave, kind: WaveStatusKind? = nil) -> Bool {
        let resolvedKind = kind ?? resolveStatusKind(for: wave)
        if isSettledCompletedWave(wave, kind: resolvedKind) {
            return false
        }
        return wave.isRunning || (resolvedKind == .stalled && wave.activeGuardrail?.code == "stalled")
    }

    private var unifiedRunningAlertEntries: [UnifiedAlertEntry] {
        guard Self.shouldShowUnifiedRunningAlerts(for: wave, kind: statusKind) else { return [] }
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
            let suppressedByUserDismiss: Bool = {
                guard isStalled else { return false }
                let target = Self.resolveCommandAlertTarget(guardrail: guardrail, wave: wave, sessions: store.sessions)
                return store.isCommandAlertLocallyDismissed(sessionId: target.sessionId, commandKey: target.commandKey)
            }()
            if !coveredByPolicy && !coveredByConflict && !suppressedByPendingInteraction && !suppressedByUserDismiss {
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

    // MARK: - ① 头部：统一左侧 3D 手办 + 状态行 + 全宽标题焦点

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

    /// 卡片头部处于运行中或待人工确认的活态布局，避免运行态误入已结束排版。
    private var isLiveHeaderState: Bool {
        wave.isRunning || isWaitingUserForWave
    }

    /// 为常规运行态补一枚克制的短状态词，避免顶部只剩孤立耗时数字。
    static func compactLiveStatusLabel(
        for kind: WaveStatusKind,
        isWaitingUser: Bool = false
    ) -> String? {
        if isWaitingUser && !shouldShowStatusTextLabel(for: kind) {
            return "等待你确认"
        }
        switch kind {
        case .executingTool: return "执行工具"
        case .thinking: return "思考中"
        case .running: return "进行中"
        default: return nil
        }
    }

    struct HeaderMascotLayoutMetrics: Equatable, Sendable {
        let layoutWidth: CGFloat
        let layoutHeight: CGFloat
        let visualSize: CGFloat
        let opticalOffsetX: CGFloat
        let opticalOffsetY: CGFloat
    }

    /// 双目光学眼眸「布局盒」与「视觉渲染尺寸」饱满居中对齐：
    /// - 槽宽 `58pt` 承载 `65×41` 双目宽画幅（紧致 `faceScale` 去四周冗余黑边，零横向撞字）；
    /// - 布局高锁死 `42pt`（双行态）/ `38pt`（单行态）；
    /// - 零不对称透明留白偏移。
    nonisolated static func headerMascotMetrics(
        hasSecondaryHeaderContent: Bool
    ) -> HeaderMascotLayoutMetrics {
        HeaderMascotLayoutMetrics(
            layoutWidth: 58,
            layoutHeight: hasSecondaryHeaderContent ? 42 : 38,
            visualSize: 60,
            opticalOffsetX: 0,
            opticalOffsetY: 0
        )
    }

    private func headerZone(
        headlineText: String?,
        triggerLine: String?,
        embedsReceiptInHeader: Bool,
        settledSummaryInHeader: String?,
        precomputedDiffInspection: WaveDiffInspectionContext? = nil
    ) -> some View {
        let showSettledCallout = isShowingSettledHygieneCallout || activeSettledCacheWarmthCalloutModel != nil
        let compactContextLine = Self.resolveCompactExternalTaskContextLine(
            for: wave,
            bannerIdentifier: externalTaskBannerIdentifier,
            bannerTitle: externalTaskBannerTitle
        )
        let hasSecondaryHeaderContent = headlineText != nil
            || embedsReceiptInHeader
        let mascotMetrics = Self.headerMascotMetrics(
            hasSecondaryHeaderContent: hasSecondaryHeaderContent
        )

        return VStack(alignment: .leading, spacing: 6) {
            if let compactContextLine {
                Text(compactContextLine)
                    .font(NotchTypography.tileLabel)
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false)
            }

            if embedsReceiptInHeader {
                HStack(alignment: .top, spacing: 8) {
                    mascotNarrateButton(metrics: mascotMetrics)
                        .padding(.top, 1)

                    deliveryReceiptStrip(
                        embeddedInHeader: true,
                        precomputedDiffInspection: precomputedDiffInspection
                    )
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                }
            } else {
                let opticalBarMetrics = HeaderMascotLayoutMetrics(
                    layoutWidth: mascotMetrics.layoutWidth,
                    layoutHeight: 32,
                    visualSize: mascotMetrics.visualSize,
                    opticalOffsetX: mascotMetrics.opticalOffsetX,
                    opticalOffsetY: mascotMetrics.opticalOffsetY
                )
                // Row 1: Balanced 12-Col Identity Bar (razor-slim 32pt per Stitch C-v3)
                HStack(alignment: .center, spacing: 8) {
                    mascotNarrateButton(metrics: opticalBarMetrics)

                    statusRow(settledSummaryInHeader: settledSummaryInHeader)
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                }
                .frame(minHeight: 32)

                // Row 2: Full 12-Col Hero Intent (6pt below Identity Bar)
                if let headlineText {
                    headlineBlock(headlineText: headlineText, triggerLine: triggerLine)
                } else if hasLiveProgressNote {
                    progressNoteBlock(asHeroIntent: true)
                }
            }

            if showSettledCallout {
                sessionHygieneSettledCallout
            }
        }
    }

    /// 当下方交付回执条已经展示校验结论（未跑编译/测试、沙箱受限、测试未通过等）时，
    /// 外部任务卡片头部不再重复念一遍相同状态词。
    static func shouldShowExternalTaskHeaderStatusText(
        hasDeliveryReceipt: Bool,
        statusKind: WaveStatusKind
    ) -> Bool {
        if !hasDeliveryReceipt {
            return true
        }
        switch statusKind {
        case .unverifiedMutation, .sandboxBlocked, .failingExit, .verifiedPass, .done:
            return false
        case .executingTool, .thinking, .compacting, .running, .waitingUser,
             .stalled, .aborted, .failingLoop, .llmStopError, .llmSilentStop:
            return true
        }
    }

    private var trailingHeaderActionControls: some View {
        HStack(alignment: .center, spacing: 10) {
            sessionHygieneInlineTrashButton

            if Self.shouldShowJumpToHostButton(
                wave: wave,
                matchesExternalTaskBanner: isMatchingExternalTaskBanner,
                hasExternalTaskBanner: hasExternalTaskBannerContext
            ) {
                jumpToHostInlineButton
            }
        }
        .fixedSize()
    }

    private var settledBtwMicroButton: some View {
        let isActive = isStandaloneBtwComposerOpen || (store.btwSession(for: wave.id)?.isVisible == true)
        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                activateBtwMode(openStandalone: true)
            }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "sparkles")
                    .font(.system(size: 8.5, weight: .semibold))
                Text("问一句")
                    .font(NotchTypography.microBadgeMedium)
            }
            .foregroundStyle(isActive ? PulsePalette.violet : PulsePalette.secondaryText)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(
                Capsule(style: .continuous)
                    .fill(isActive ? PulsePalette.violet.opacity(0.16) : PulsePalette.matteTabActive)
            )
            .fixedSize()
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .help("仅旁路问答：查当前波次摘要，不打断也不写入主会话")
    }

    private func statusRow(settledSummaryInHeader: String?) -> some View {
        HStack(alignment: .center, spacing: 10) {
            if isLiveHeaderState {
                // 运行态：左段锚点 + 中段留白 + 右段上下文环与操作组
                statusChip
                    .allowsHitTesting(false)
                    .layoutPriority(2)

                if let trigger = wave.externalTask?.triggerLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !trigger.isEmpty {
                    HStack(spacing: 4) {
                        Text("·")
                            .foregroundStyle(PulsePalette.tertiaryText)
                        Text(trigger)
                            .foregroundStyle(PulsePalette.metaText)
                    }
                    .font(NotchTypography.rowSecondary)
                    .lineLimit(1)
                    .fixedSize()
                    .allowsHitTesting(false)
                    .layoutPriority(1)
                }

                if wave.isHeadlessOrchestrated && !hasExternalTaskBannerContext {
                    headlessOrchestratedPill
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                if let worktreeMeta = resolvedWorktreeMeta, worktreeMeta.isWorktree {
                    worktreeHeaderBadge(meta: worktreeMeta)
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                Spacer(minLength: 8)

                headerRightTelemetryView
                    .allowsHitTesting(false)
                    .layoutPriority(1.5)

                trailingHeaderActionControls
                    .layoutPriority(2)
            } else {
                // 已结束且无内嵌交付回执：左段显示本轮结论或异常状态 + 右段上下文环、柔和耗时与跳转
                if Self.shouldShowStatusTextLabel(for: statusKind) {
                    statusChip
                        .allowsHitTesting(false)
                        .layoutPriority(2)
                } else {
                    let shortFallback = statusKind == .verifiedPass ? "已实测通过" : "已完成"
                    let headerSummaryText = settledSummaryInHeader ?? shortFallback
                    HStack(alignment: .center, spacing: 6) {
                        Image(systemName: "checkmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(statusKind == .verifiedPass ? PulsePalette.emerald : PulsePalette.secondaryText)

                        Text(headerSummaryText)
                            .font(NotchTypography.statusInline)
                            .foregroundStyle(settledSummaryInHeader != nil ? Color(agentPulseHex: 0xDCE0E8) : PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .allowsHitTesting(false)
                    .layoutPriority(1)
                }

                if wave.isHeadlessOrchestrated && !hasExternalTaskBannerContext {
                    headlessOrchestratedPill
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                if let worktreeMeta = resolvedWorktreeMeta, worktreeMeta.isWorktree {
                    worktreeHeaderBadge(meta: worktreeMeta)
                        .fixedSize()
                        .layoutPriority(1.5)
                }

                Spacer(minLength: 8)

                if !Self.shouldShowStatusTextLabel(for: statusKind), let duration = wave.durationSeconds {
                    Text(clockDurationText(duration))
                        .font(NotchTypography.statusInline)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                        .allowsHitTesting(false)
                        .layoutPriority(2)
                }

                headerRightTelemetryView
                    .allowsHitTesting(false)
                    .layoutPriority(1.5)

                trailingHeaderActionControls
                    .layoutPriority(2)
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func headlineBlock(headlineText: String?, triggerLine: String?) -> some View {
        if let headlineText {
            VStack(alignment: .leading, spacing: 3) {
                Text(headlineText)
                    .font(NotchTypography.heroIntent)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineSpacing(4)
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
            .allowsHitTesting(false)
        }
    }

    /// 4 段式架构已移除卡片头部脆弱的「···」盲盒；所有插话/暂停/写评论入口统一沉到底部 Zone 4 固定交互槽。
    static func shouldShowMoreActionsTrigger(for wave: WorkWave) -> Bool {
        false
    }

    static func resolveOpticalEmotion(
        for wave: WorkWave,
        statusKind: WaveStatusKind,
        isWaitingUser: Bool,
        verifiedPass: Bool,
        hasIncompletePlanWarning: Bool
    ) -> OpticalEyeEmotion {
        // 1. 待用户审批/确认最高优（琥珀期待眼神）
        if isWaitingUser || statusKind == .waitingUser {
            return .waiting
        }
        // 2. 运行中：仅真正硬卡死给 .alert 红眼；正常思考/执行工具/压缩上下文一律保持专注 .working
        //    （严禁被运行期间尚未跑测的 wave.health == .watch 抢切 .suspicious 眯眼斜睨）
        if wave.isRunning {
            return statusKind == .stalled ? .alert : .working
        }
        // 3. 已结束态：仅明确终态硬失败才给 .alert 红眼（严禁被历史累计 verifyFailCount > 0 或黄色计划清单提醒误触红眼）
        let isRealTerminalError = statusKind == .stalled
            || statusKind == .failingExit
            || statusKind == .llmStopError
            || (statusKind == .failingLoop && !verifiedPass && wave.verifyPassCount == 0)
        if isRealTerminalError {
            return .alert
        }
        // 4. 仅真实捕获阻塞级未验真静默作弊/实质风险（如删断言、未验证实质风险）才给 .suspicious 审视斜睨
        if wave.silentRisk?.hasBlockingSubstantiveRisk(verifiedPass: verifiedPass) == true {
            return .suspicious
        }
        // 5. 黄色计划清单未完/删去提醒与卡片 ⚠️ 同色调：温和琥珀 .waiting（绝不红眼）
        if hasIncompletePlanWarning {
            return .waiting
        }
        if statusKind == .verifiedPass || wave.evidenceLevel == .verifiedPass || verifiedPass {
            return .verified
        }
        return .idle
    }

    private func resolvedOpticalEmotion() -> OpticalEyeEmotion {
        let verifiedPass = activeDeliveryReceipt?.isVerifiedPass == true
        let hasIncompletePlanWarning = incompletePlanSummary != nil
        return Self.resolveOpticalEmotion(
            for: wave,
            statusKind: statusKind,
            isWaitingUser: isWaitingUserForWave,
            verifiedPass: verifiedPass,
            hasIncompletePlanWarning: hasIncompletePlanWarning
        )
    }

    private func mascotNarrateButton(metrics: HeaderMascotLayoutMetrics) -> some View {
        InteractiveMascotFocusButton(
            agentType: headerAgentType,
            isProcessing: wave.isRunning,
            isVisible: store.isExpanded,
            emotion: resolvedOpticalEmotion(),
            metrics: metrics,
            isExternalTask: wave.isHeadlessOrchestrated,
            onFocusHost: focusWaveHostFromMascot
        )
        .contextMenu { mascotContextMenu() }
    }

    private func focusWaveHostFromMascot() {
        if store.activeOnboardingStep == .mascotNarrate {
            store.advanceOnboardingStep()
        }
        store.activateWavePanel(wave, workspace: store.selectedWorkspace ?? owningWorkspace)
    }

    @ViewBuilder
    private func mascotContextMenu() -> some View {
        Button {
            focusWaveHostFromMascot()
        } label: {
            Label(wave.isHeadlessOrchestrated ? "打开外部任务 ↗" : "跳回原窗口 ↗", systemImage: "arrow.up.forward")
        }
    }

    // MARK: - 静态规则判断（外部任务去重与统一纠偏/返工口径）

    static func matchesExternalTaskBanner(
        task: ExternalTaskContext?,
        bannerIdentifier: String?,
        bannerTitle: String?
    ) -> Bool {
        guard let task else { return false }
        if let taskId = task.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           let bannerId = bannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !taskId.isEmpty,
           !bannerId.isEmpty,
           taskId.caseInsensitiveCompare(bannerId) == .orderedSame {
            return true
        }
        if let taskTitle = task.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           let bannerTitle = bannerTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !taskTitle.isEmpty,
           !bannerTitle.isEmpty,
           taskTitle == bannerTitle {
            return true
        }
        return false
    }

    static func shouldShowJumpToHostButton(
        wave: WorkWave,
        matchesExternalTaskBanner: Bool,
        hasExternalTaskBanner: Bool = false
    ) -> Bool {
        !(wave.isHeadlessOrchestrated && (matchesExternalTaskBanner || hasExternalTaskBanner))
    }

    static func shouldShowExternalTaskIdentifierBadge(task: ExternalTaskContext, bannerIdentifier: String?) -> Bool {
        guard let taskId = task.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !taskId.isEmpty else {
            return false
        }
        guard let bannerId = bannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !bannerId.isEmpty else {
            return true
        }
        return taskId.caseInsensitiveCompare(bannerId) != .orderedSame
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
        let isLiveOrStalled = wave.isRunning || resolveStatusKind(for: wave) == .stalled
        return isLiveOrStalled && wave.supportsLiveSteering && wave.pendingHeadlessSteering == nil
    }

    static func shouldShowBottomCommandDock(for wave: WorkWave, kind: WaveStatusKind? = nil) -> Bool {
        let resolvedKind = kind ?? resolveStatusKind(for: wave)
        if (wave.isRunning || resolvedKind == .stalled) && wave.supportsLiveSteering {
            return true
        }
        return shouldShowSettledExternalTaskReworkTrigger(for: wave)
    }

    static func pendingSteeringStatusPrefix(
        for mode: HeadlessSteeringMode,
        isWaitingOnSubagent: Bool
    ) -> String {
        if isWaitingOnSubagent {
            return mode == .hardBrake
                ? "已排队（当前子任务返回后立即拦停）"
                : "已排队（当前子任务返回后自动注入）"
        }
        return mode == .hardBrake
            ? "已排队（下次调工具时立即拦停）"
            : "已排队（当前步骤结束后自动注入）"
    }

    static func shouldShowHardBrakeUpgradeInPendingStrip(
        for wave: WorkWave,
        pending: PendingHeadlessSteeringSummary
    ) -> Bool {
        pending.mode == .softInject && wave.canHardBrakeSteering
    }

    static func shouldShowSettledExternalTaskReworkTrigger(for wave: WorkWave) -> Bool {
        wave.isHeadlessOrchestrated
            && !wave.isRunning
            && !(wave.externalTask?.issueId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    /// 检测输入框是否键入 `/btw ` / `/btw\t` / `/btw\n` 前缀（大小写不敏感）。
    static func detectBtwPrefix(in raw: String) -> (matched: Bool, remainder: String) {
        let lower = raw.lowercased()
        guard lower.hasPrefix("/btw ") || lower.hasPrefix("/btw\t") || lower.hasPrefix("/btw\n") else {
            return (false, raw)
        }
        let remainderStart = raw.index(raw.startIndex, offsetBy: 5)
        let remainder = raw[remainderStart...].drop(while: { $0 == " " || $0 == "\t" || $0 == "\n" })
        return (true, String(remainder))
    }

    /// Decision 4A：仅当底栏既无 liveSteeringBottomDock 也无 settledReworkBottomDock 时，才在头部显示轻量「问一句」微按钮。
    static func shouldShowSettledBtwTrigger(for wave: WorkWave, isStalled: Bool) -> Bool {
        let hasLiveSteeringDock = (wave.isRunning || isStalled) && wave.supportsLiveSteering
        let hasSettledReworkDock = shouldShowSettledExternalTaskReworkTrigger(for: wave)
        return !hasLiveSteeringDock && !hasSettledReworkDock
    }

    /// 底栏左端两段切换胶囊文案：常规运行中纠偏 vs 外部任务评论，右侧统一为 `/btw`。
    static func dockModeSegmentLabels(isSettledExternal: Bool) -> (primary: String, sideAsk: String) {
        (primary: isSettledExternal ? "评论" : "纠偏", sideAsk: "/btw")
    }

    /// 供 UI 回归测试离屏渲染不同 `/btw` 交互态，不改变正式 memberwise init 签名。
    static func makeForBtwTesting(
        store: PulseStore,
        wave: WorkWave,
        isFocusCard: Bool = true,
        isBtwModeActive: Bool = false,
        isStandaloneBtwComposerOpen: Bool = false
    ) -> WaveCard {
        var card = WaveCard(store: store, wave: wave, isFocusCard: isFocusCard)
        card._isBtwModeActive = State(initialValue: isBtwModeActive)
        card._isStandaloneBtwComposerOpen = State(initialValue: isStandaloneBtwComposerOpen)
        return card
    }

    private var hasExternalTaskBannerContext: Bool {
        if hasExternalTaskRequirementRail {
            return true
        }
        let hasId = !(externalTaskBannerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasTitle = !(externalTaskBannerTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return hasId || hasTitle
    }

    private var isMatchingExternalTaskBanner: Bool {
        Self.matchesExternalTaskBanner(
            task: wave.externalTask,
            bannerIdentifier: externalTaskBannerIdentifier,
            bannerTitle: externalTaskBannerTitle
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

    private var jumpToHostInlineButton: some View {
        let hasIssueUrl = !(wave.externalTask?.issueUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let helpText = hasIssueUrl ? "在浏览器打开 \(externalTaskProviderName) 任务" : "点击切换到对应的 Agent 宿主窗口面板"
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
        let compactLiveLabel = (!showTextLabel && isLiveHeaderState)
            ? Self.compactLiveStatusLabel(for: statusKind, isWaitingUser: isWaitingUserForWave)
            : nil
        let hasLeadingLabel = showTextLabel || compactLiveLabel != nil
        let dotSeparator = Circle()
            .fill(Color.white.opacity(0.22))
            .frame(width: 2.5, height: 2.5)

        return HStack(alignment: .center, spacing: 6) {
            if showTextLabel {
                statusIndicatorGlyph

                Text(statusLabel)
                    .font(NotchTypography.statusInline)
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .fixedSize()
            } else if let compactLiveLabel {
                if !isWaitingUserForWave && (statusKind == .thinking || statusKind == .executingTool) {
                    Circle()
                        .fill(tint)
                        .frame(width: 6, height: 6)
                } else {
                    Circle()
                        .fill(isWaitingUserForWave ? PulsePalette.amber : tint)
                        .frame(width: 6, height: 6)
                }

                Text(compactLiveLabel)
                    .font(NotchTypography.statusInline)
                    .foregroundStyle(Color(agentPulseHex: 0xDCE0E8))
                    .lineLimit(1)
                    .fixedSize()
            }

            if statusKind.isActiveRunning, totalStartedAt > 0 {
                if hasLeadingLabel {
                    dotSeparator
                }
                LiveElapsedText(
                    startedAtMs: totalStartedAt,
                    tint: PulsePalette.secondaryText,
                    prefix: "",
                    stuckThresholdSeconds: .infinity,
                    isPaused: !store.visualExpanded,
                    font: NotchTypography.statusInline,
                    useClockFormat: true
                )
            } else if let duration = wave.durationSeconds {
                if hasLeadingLabel {
                    dotSeparator
                }
                Text(clockDurationText(duration))
                    .font(NotchTypography.statusInline)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize()
            }
        }
        .fixedSize()
        .help(statusLabel)
    }

    private var contextRingPayload: (used: Int, window: Int, ratio: Double?)? {
        if let telemetry = wave.liveTelemetry,
           let latest = telemetry.latestContextTokens,
           let window = telemetry.contextWindowTokens,
           latest > 0, window > 0 {
            return (latest, window, telemetry.contextFillRatio)
        }
        if let hygiene = wave.sessionHygiene,
           let latest = hygiene.latestContextTokens,
           let window = hygiene.contextWindowTokens,
           latest > 0, window > 0 {
            return (latest, window, hygiene.contextFillRatio)
        }
        return nil
    }

    @ViewBuilder
    private var headerRightTelemetryView: some View {
        if store.contextDisplayMode == .hidden {
            EmptyView()
        } else if let ring = contextRingPayload {
            SchemeAContextRingView(
                usedTokens: ring.used,
                windowTokens: ring.window,
                ratio: ring.ratio,
                helpText: liveTelemetryHelpText,
                showsTokenRatio: store.contextDisplayMode == .ringPercentTokens
            )
        } else if store.showSessionTokenUsage,
                  let summary = Self.liveTelemetryDisplayText(
                      for: wave,
                      showSessionTokenUsage: true
                  ) {
            Text(summary)
                .font(NotchTypography.metricMeta)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .lineLimit(1)
                .truncationMode(.tail)
                .fixedSize()
                .help(liveTelemetryHelpText)
        }
    }

    @ViewBuilder
    private var liveTelemetryLabel: some View {
        if let summary = Self.liveTelemetryDisplayText(
            for: wave,
            showSessionTokenUsage: store.showSessionTokenUsage
        ) {
            HStack(alignment: .center, spacing: 5) {
                Text("·")
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.tertiaryText)

                Text(summary)
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .help(liveTelemetryHelpText)
        }
    }

    private var liveTelemetryHelpText: String {
        var base = WaveTelemetryFormatter.tooltipText(
            telemetry: wave.liveTelemetry,
            hygiene: wave.sessionHygiene
        )
        if !wave.isRunning,
           let receipt = wave.autoCompactReceipt,
           let trace = Self.autoCompactTraceText(for: receipt) {
            base = base.isEmpty ? trace : "\(base)\n\(trace)"
        }
        return base
    }

    static func autoCompactTraceText(for receipt: AutoCompactReceipt) -> String? {
        guard receipt.tokensBefore > 0 else { return nil }
        let beforeText = WaveTelemetryFormatter.compactWindowTokenCount(receipt.tokensBefore)
        let afterText = WaveTelemetryFormatter.compactWindowTokenCount(receipt.tokensAfter)
        let ratio = receipt.reclaimedRatio.isFinite
            ? receipt.reclaimedRatio
            : Double(max(0, receipt.tokensBefore - receipt.tokensAfter)) / Double(receipt.tokensBefore)
        let pct = Int((max(0, min(1, ratio)) * 100.0).rounded())
        return "已自动整理上下文（\(beforeText) → \(afterText)，释放 \(pct)%）"
    }

    @ViewBuilder
    private var autoCompactReceiptStrip: some View {
        if !wave.isRunning,
           let receipt = wave.autoCompactReceipt,
           let traceText = Self.autoCompactTraceText(for: receipt) {
            HStack(alignment: .center, spacing: 6) {
                Text(traceText)
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                Button {
                    store.requestOpenContextPolicySettings()
                } label: {
                    Text("调整")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.metaText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("前往设置调整自动整理策略")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkSubFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5)
            )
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

    static func liveTelemetryDisplayText(
        for wave: WorkWave,
        showSessionTokenUsage: Bool
    ) -> String? {
        let contextGauge: String? = {
            if let telemetry = wave.liveTelemetry,
               let latest = telemetry.latestContextTokens,
               let window = telemetry.contextWindowTokens {
                return WaveTelemetryFormatter.compactContextGauge(
                    usedTokens: latest,
                    windowTokens: window,
                    ratio: telemetry.contextFillRatio
                )
            }
            if let hygiene = wave.sessionHygiene,
               let latest = hygiene.latestContextTokens,
               let window = hygiene.contextWindowTokens {
                return WaveTelemetryFormatter.compactContextGauge(
                    usedTokens: latest,
                    windowTokens: window,
                    ratio: hygiene.contextFillRatio
                )
            }
            return nil
        }()

        if showSessionTokenUsage,
           let summary = liveTelemetrySummaryText(
               for: wave.liveTelemetry,
               isRunning: wave.isRunning,
               showSessionTokenUsage: true
           ) {
            if let contextGauge, !summary.contains(contextGauge) {
                return "\(summary) · \(contextGauge)"
            }
            return summary
        }

        guard let contextGauge else { return nil }
        let ratio = wave.liveTelemetry?.contextFillRatio ?? wave.sessionHygiene?.contextFillRatio ?? 0
        let decision = wave.sessionHygiene?.decision
        let hasNotableContextSignal = (decision?.severity != nil && decision?.severity != HygieneDecisionSeverity.none)
            || (decision?.recommendedAction != nil && decision?.recommendedAction != HygieneRecommendedAction.none)
            || (ratio.isFinite && ratio >= 0.50)
        return hasNotableContextSignal ? contextGauge : nil
    }

    @ViewBuilder
    private var sessionHygieneInlineTrashButton: some View {
        if !wave.isRunning,
           !isShowingSettledHygieneCallout,
           let hygiene = wave.sessionHygiene {
            let decision = SessionHygieneRolloverCopy.resolvedDecision(
                for: hygiene,
                isRunning: false,
                isHeadlessOrchestrated: wave.isHeadlessOrchestrated,
                coldCacheAlertEnabled: store.coldCacheAlertEnabled
            )
            if decision.recommendedAction == .none {
                let trashablePaths = trashableTempPaths(for: hygiene)
                if !trashablePaths.isEmpty {
                    sessionTempTrashButton(for: hygiene, paths: trashablePaths, compact: true)
                }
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
        Text("后台自动运行")
            .font(NotchTypography.microBadge)
            .lineLimit(1)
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
        .help("Git Worktree 分支目录：\(meta.branch ?? shortBranch)")
    }

    @ViewBuilder
    private var fileConflictIsolationStrip: some View {
        let activeConflicts: [FileConflictDetail] = {
            if let own = wave.fileConflicts, !own.isEmpty { return own }
            return workspaceFileConflicts ?? []
        }()
        if !activeConflicts.isEmpty, !suppressFileConflictGuardrail {
            let workspaceCwd = steeringWorkspaceCwd
            let isIsolating = !workspaceCwd.isEmpty && store.worktreeBusyPaths.contains(workspaceCwd)
            let isolateAction: (() -> Void)? = !workspaceCwd.isEmpty ? {
                triggerIsolateWorktree(repoRoot: workspaceCwd, conflicts: activeConflicts)
            } : nil
            let fallbackPrompt = "检测到并发文件冲突（\(activeConflicts.prefix(3).map(\.fileName).joined(separator: ", "))），请先暂停继续写入冲突文件，核对 git diff 后再继续。"
            let prompt = workspaceConflictPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
            let focusableSessionIds = FileConflictBanner.focusableSessionIds(
                for: activeConflicts,
                in: owningWorkspace ?? store.selectedWorkspace,
                sessions: store.sessions
            )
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
                focusableSessionIds: focusableSessionIds,
                onIsolateWorktree: isolateAction,
                isIsolatingWorktree: isIsolating
            )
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

                    Text("已新建隔离目录 · \(branchLabel)")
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
                    .help("在 Finder 中打开新建的隔离目录：\(createdPath)")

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
                    .help("在终端打开新建的隔离目录：\(createdPath)")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(PulsePalette.silkElevatedFill)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(PulsePalette.emerald.opacity(0.18), lineWidth: 0.5)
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
    private var contractConflictStrip: some View {
        let workspaceConflicts = owningWorkspace?.contractConflicts ?? []
        let conflicts = workspaceConflicts.isEmpty ? (wave.contractConflicts ?? []) : workspaceConflicts
        if !conflicts.isEmpty {
            ContractConflictBanner(
                conflicts: conflicts,
                onCopySyncPrompt: { prompt in
                    store.copyToClipboard(prompt, toast: "接口同步提示已复制 ✓")
                }
            )
        }
    }

    @ViewBuilder
    private var testTamperingWarningStrip: some View {
        if !wave.isRunning {
            let weakenedFindings = (wave.silentRisk?.findings ?? []).filter {
                $0.code == "test_assertion_weakened"
            }
            let hasHigh = weakenedFindings.contains(where: \.isHigh)
            if Self.shouldShowTestTamperingWarningStrip(
                isRunning: wave.isRunning,
                weakenedFindings: weakenedFindings,
                hasSettledDeliveryReceipt: hasSettledDeliveryReceipt
            ),
               let summary = Self.testTamperingWarningSummary(for: weakenedFindings) {
                let tint = hasHigh ? PulsePalette.coral : PulsePalette.warn
                let fixPrompt = hasSettledDeliveryReceipt
                    ? nil
                    : SilentRiskFixPromptBuilder.build(findings: weakenedFindings, waveTitle: wave.title)

                HStack(alignment: .center, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(tint)

                    Text(summary)
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if let fixPrompt {
                        Button {
                            store.copyToClipboard(fixPrompt, toast: "代码隐患修复指令已复制 ✓")
                            Self.recordCopySteering(
                                for: wave,
                                in: store,
                                workspaceCwd: owningWorkspace?.cwd,
                                workspaceProjectName: owningWorkspace?.projectName,
                                prompt: fixPrompt
                            )
                        } label: {
                            Text("复制修复指令")
                                .font(NotchTypography.microBadge)
                                .foregroundStyle(tint)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(tint.opacity(0.14))
                                )
                                .fixedSize()
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("复制测试断言弱化修复指令")
                    }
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
                        .stroke(tint.opacity(0.24), lineWidth: 1)
                )
            }
        }
    }

    static func normalizedMainBranchName(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let stripped = trimmed.hasPrefix("refs/heads/")
            ? String(trimmed.dropFirst("refs/heads/".count))
            : trimmed
        guard !stripped.isEmpty, stripped != "HEAD" else { return nil }
        return stripped
    }

    static func isVigilManagedWorktree(
        meta: WorktreeMeta,
        worktreePath: String,
        lastCreatedPath: String? = nil,
        lastCreatedBranch: String? = nil
    ) -> Bool {
        guard meta.isWorktree else { return false }
        if let explicit = meta.isVigilManaged {
            return explicit
        }
        let path = worktreePath.trimmingCharacters(in: .whitespacesAndNewlines)
        if path.contains("/.vigil-worktrees/") {
            return true
        }
        let rawBranch = meta.branch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let branch = rawBranch.hasPrefix("refs/heads/")
            ? String(rawBranch.dropFirst("refs/heads/".count))
            : rawBranch
        if branch.hasPrefix("vigil/") {
            return true
        }
        if let createdPath = lastCreatedPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !createdPath.isEmpty, !path.isEmpty, path == createdPath {
            return true
        }
        if let createdBranch = lastCreatedBranch?.trimmingCharacters(in: .whitespacesAndNewlines),
           !createdBranch.isEmpty, !branch.isEmpty {
            let strippedCreated = createdBranch.hasPrefix("refs/heads/")
                ? String(createdBranch.dropFirst("refs/heads/".count))
                : createdBranch
            if !strippedCreated.isEmpty, branch == strippedCreated {
                return true
            }
        }
        return false
    }

    static func resolvedMergeBackLabel(meta: WorktreeMeta, fallbackMainBranch: String?) -> String {
        if let resolved = normalizedMainBranchName(meta.mainBranch)
            ?? normalizedMainBranchName(fallbackMainBranch) {
            return "合并回本地 \(resolved)"
        }
        return "合并回本地主仓"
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
                if Self.isVigilManagedWorktree(
                    meta: meta,
                    worktreePath: resolvedWorktreePath,
                    lastCreatedPath: store.lastCreatedWorktreePath,
                    lastCreatedBranch: store.lastCreatedWorktreeBranch
                ) {
                let isBusy = !resolvedWorktreePath.isEmpty && store.worktreeBusyPaths.contains(resolvedWorktreePath)
                let shortBranch = Self.shortWorktreeBranchName(branch)
                let baseBranch = Self.normalizedMainBranchName(meta.mainBranch)
                    ?? resolvedMainBranchName(mainRepoRoot: mainRepoRoot)
                let mergeBackLabel = Self.resolvedMergeBackLabel(meta: meta, fallbackMainBranch: baseBranch)
                let fullBaseBranch = baseBranch ?? "主仓"
                let displayBaseBranch: String = {
                    guard fullBaseBranch.count > 22 else { return fullBaseBranch }
                    return "\(fullBaseBranch.prefix(10))…\(fullBaseBranch.suffix(8))"
                }()
                let mergeConfirmText = "合并回本地 \(displayBaseBranch) 前将自动拍安全快照"
                let mergeConfirmFullHelp = "合并回本地 \(fullBaseBranch) 前将自动拍安全快照"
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

                            Text(mergeConfirmText)
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(2)
                                .truncationMode(.middle)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .help(mergeConfirmFullHelp)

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
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(PulsePalette.silkSubFill)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5)
                )
                }
            }
        }
    }

    private func resolvedMainBranchName(mainRepoRoot: String) -> String? {
        let normalizedRoot = mainRepoRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedRoot.isEmpty else { return nil }
        if let mainWs = store.workspaces.first(where: {
            $0.cwd.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedRoot
        }),
           let rawBranch = mainWs.gitSummary?.branch {
            return Self.normalizedMainBranchName(rawBranch)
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

    /// 统一波次右置极轻中性三点触发器：运行中支持任务干预（插话纠偏 / 暂停下一步）；已结束或不可干预时隐藏。
    @ViewBuilder
    private var interactiveSteeringInlineTriggers: some View {
        if Self.shouldShowMoreActionsTrigger(for: wave) {
            let workspaceCwd = steeringWorkspaceCwd
            let isSteeringBusy = !workspaceCwd.isEmpty && store.isSteeringBusy(cwd: workspaceCwd, sessionId: steeringSessionId)
            let isActive = isSteeringMenuExpanded || isEditingSoftSteering || isConfirmingHardBrake

            SubtleHeaderIconButton(
                systemName: "ellipsis",
                isActive: isActive,
                isBusy: isSteeringBusy,
                helpText: "更多操作（插话纠偏、暂停下一步）",
                accessibilityLabel: "更多任务操作"
            ) {
                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                    if isActive {
                        isSteeringMenuExpanded = false
                        isEditingSoftSteering = false
                        softSteeringText = ""
                        clearSoftSteeringAttachments(deleteManagedTempFiles: true)
                        isConfirmingHardBrake = false
                    } else {
                        isSteeringMenuExpanded = true
                    }
                }
            }
            .disabled(workspaceCwd.isEmpty || isSteeringBusy)
            .opacity((workspaceCwd.isEmpty || isSteeringBusy) ? 0.5 : 1.0)
        }
    }

    private var isWaitingOnRunningSubagent: Bool {
        if wave.childWorkers.contains(where: \.isRunning) {
            return true
        }
        if (wave.subagents ?? []).contains(where: \.isRunning) {
            return true
        }
        if (wave.currentStepLabel ?? "").contains("等待子任务") {
            return true
        }
        return allTimelineSteps.contains { step in
            step.isRunning && (step.kind == "subagent" || step.label.contains("等待子任务"))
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
        let statusPrefix = Self.pendingSteeringStatusPrefix(
            for: pending.mode,
            isWaitingOnSubagent: isWaitingOnRunningSubagent
        )
        let trimmedMsg = pending.message.trimmingCharacters(in: .whitespacesAndNewlines)

        HStack(alignment: .center, spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(tint)

            Text("\(statusPrefix)：\(modeTitle)\(trimmedMsg.isEmpty ? "" : " · \(trimmedMsg)")")
                .font(NotchTypography.rowSecondary)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.bodyText)
                .lineLimit(2)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(trimmedMsg.isEmpty ? "\(statusPrefix)：\(modeTitle)" : "\(statusPrefix)：\(modeTitle) · \(trimmedMsg)")

            HStack(spacing: 5) {
                if Self.shouldShowHardBrakeUpgradeInPendingStrip(for: wave, pending: pending),
                   !isConfirmingHardBrake {
                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            isConfirmingHardBrake = true
                        }
                    } label: {
                        Text("暂停下一步")
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.coral)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.coral.opacity(0.14))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(workspaceCwd.isEmpty || isBusy)
                    .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                    .help("升级为暂停下一步：不取消原排队，AI 下次调工具时立即拦停汇报")
                }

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

                if isHardBrake {
                    Button {
                        store.forceSettleSession(
                            cwd: workspaceCwd,
                            sessionId: resolvedSessionId,
                            reason: "user_marked_finished_from_pending_brake"
                        )
                    } label: {
                        Text("标为已结束")
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.06))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(workspaceCwd.isEmpty || isBusy)
                    .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                    .help("若网页或远端任务已停止，直接结束本地运行态并清空排队指令")
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(PulsePalette.silkElevatedFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(
                    isHardBrake ? PulsePalette.coral.opacity(0.24) : PulsePalette.amber.opacity(0.20),
                    lineWidth: 0.5
                )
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
        let canSend = !workspaceCwd.isEmpty && (!trimmedSteering.isEmpty || !softSteeringAttachments.isEmpty) && !isBusy

        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                TextField(placeholder, text: $softSteeringText)
                    .textFieldStyle(.plain)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.primaryText)
                    .focused($focusedInlineField, equals: .softSteering)
                    .onSubmit {
                        guard canSend else { return }
                        submitSoftSteering(
                            workspaceCwd: workspaceCwd,
                            resolvedSessionId: resolvedSessionId,
                            message: trimmedSteering
                        )
                    }
                    .onExitCommand {
                        cancelSoftSteering()
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(PulsePalette.silkInk.opacity(0.65))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(PulsePalette.hairline, lineWidth: 0.5)
                    )

                inlineImageAttachmentButton(
                    hasAttachments: !softSteeringAttachments.isEmpty,
                    isBusy: isBusy
                ) {
                    handleAddInlineImage(for: .softSteering)
                }

                Button {
                    guard canSend else { return }
                    submitSoftSteering(
                        workspaceCwd: workspaceCwd,
                        resolvedSessionId: resolvedSessionId,
                        message: trimmedSteering
                    )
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
                    cancelSoftSteering()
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

            if !softSteeringAttachments.isEmpty {
                inlineAttachmentThumbnailStrip(softSteeringAttachments) { attachment in
                    removeSoftSteeringAttachment(attachment)
                }
            }

            Text("排队生效 · 支持 ⌘V 粘贴截图，AI 下一次执行工具时自动插入，不打断当前步骤")
                .font(NotchTypography.rowSecondary)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .onAppear {
            installInlinePasteKeyMonitorIfNeeded()
        }
    }

    static func optimisticSubmissionToast(
        isComment: Bool,
        attachmentCount: Int,
        allImages: Bool = true
    ) -> String {
        let unitLabel = allImages ? "张图" : "个附件"
        if isComment {
            return attachmentCount > 0
                ? "评论已提交（含 \(attachmentCount) \(unitLabel)），后台投递中…"
                : "评论已提交，后台投递中…"
        }
        return attachmentCount > 0
            ? "已发出（含 \(attachmentCount) \(unitLabel)），后台投递中…"
            : "已发出，正在后台投递…"
    }

    static func shouldRestoreDraftAfterFailure(
        currentText: String,
        currentAttachmentCount: Int
    ) -> Bool {
        currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && currentAttachmentCount == 0
    }

    private func submitSoftSteering(
        workspaceCwd: String,
        resolvedSessionId: String?,
        message: String
    ) {
        let submittedText = message
        let submittedAttachments = softSteeringAttachments
        let attachmentPaths = submittedAttachments.map(\.filePath)

        // 乐观 0ms 释放输入锁与焦点，并用统一 contentResize 弹簧收合底栏，避免先硬跳再改窗高的两段式割裂。
        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
            softSteeringText = ""
            softSteeringAttachments = []
            isEditingSoftSteering = false
            isSteeringMenuExpanded = false
            if focusedInlineField == .softSteering {
                focusedInlineField = nil
            }
        }
        store.setInlineInputActive(id: "headless-\(wave.id)", active: false)
        removeInlinePasteKeyMonitorIfUnused()

        var callbackFired = false
        store.enqueueHeadlessSteering(
            cwd: workspaceCwd,
            sessionId: resolvedSessionId,
            mode: .softInject,
            message: message,
            attachments: attachmentPaths,
            suppressOptimisticToast: true,
            onResult: { ok in
                callbackFired = true
                guard !ok else { return }
                if Self.shouldRestoreDraftAfterFailure(
                    currentText: softSteeringText,
                    currentAttachmentCount: softSteeringAttachments.count
                ) {
                    softSteeringText = submittedText
                    softSteeringAttachments = submittedAttachments
                    store.showToast("插话投递失败，草稿已保留")
                }
            }
        )

        if !callbackFired {
            store.showToast(
                Self.optimisticSubmissionToast(
                    isComment: false,
                    attachmentCount: attachmentPaths.count,
                    allImages: submittedAttachments.allSatisfy(\.isImage)
                )
            )
        }
    }

    private func prefillBottomDockSteering(_ prompt: String) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            if !trimmed.isEmpty {
                softSteeringText = trimmed
            }
            activateLiveSteeringInput()
        }
    }

    private func cancelSoftSteering() {
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            isEditingSoftSteering = false
            isSteeringMenuExpanded = false
            softSteeringText = ""
            clearSoftSteeringAttachments(deleteManagedTempFiles: true)
        }
        removeInlinePasteKeyMonitorIfUnused()
    }

    private func removeSoftSteeringAttachment(_ attachment: CommentImageAttachment) {
        softSteeringAttachments.removeAll { $0.id == attachment.id }
        CommentImageAttachmentStore.removeManagedTempFile(attachment)
    }

    private func clearSoftSteeringAttachments(deleteManagedTempFiles: Bool) {
        guard !softSteeringAttachments.isEmpty else { return }
        if deleteManagedTempFiles {
            CommentImageAttachmentStore.removeManagedTempFiles(softSteeringAttachments)
        }
        softSteeringAttachments = []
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
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isConfirmingHardBrake = false
                        isSteeringMenuExpanded = false
                    }
                    store.forceSettleSession(
                        cwd: workspaceCwd,
                        sessionId: resolvedSessionId,
                        reason: "user_marked_finished_from_pause_confirm"
                    )
                } label: {
                    Text("标为已结束")
                        .font(NotchTypography.microBadge)
                        .lineLimit(1)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(0.06))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .disabled(workspaceCwd.isEmpty || isBusy)
                .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                .help("若远端任务其实已经结束但本地仍在空转，直接收口本地状态")

                if statusKind == .stalled {
                    Button {
                        guard !workspaceCwd.isEmpty, !isBusy else { return }
                        store.enqueueHeadlessSteering(
                            cwd: workspaceCwd,
                            sessionId: resolvedSessionId,
                            mode: .hardBrake,
                            message: "检测到卡死，已发送温和终止信号并请求立即暂停汇报现状",
                            terminateStalledProcess: true,
                            onResult: { ok in
                                guard ok else { return }
                                isConfirmingHardBrake = false
                                isSteeringMenuExpanded = false
                            }
                        )
                    } label: {
                        Text("急停并结束卡死进程")
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.coral)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.coral.opacity(0.14))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(workspaceCwd.isEmpty || isBusy)
                    .help("向确认卡死的子进程发送 SIGTERM（绝不 SIGKILL），同时排队急停指令")
                }

                Button {
                    guard !workspaceCwd.isEmpty, !isBusy else { return }
                    store.enqueueHeadlessSteering(
                        cwd: workspaceCwd,
                        sessionId: resolvedSessionId,
                        mode: .hardBrake,
                        message: "请立即停止当前方向的改动，切勿提交或推送，先汇报现状",
                        onResult: { ok in
                            guard ok else { return }
                            isConfirmingHardBrake = false
                            isSteeringMenuExpanded = false
                        }
                    )
                } label: {
                    HStack(spacing: 4) {
                        if isBusy {
                            ProgressView()
                                .controlSize(.mini)
                                .scaleEffect(0.6)
                                .frame(width: 9, height: 9)
                        }
                        Text("确认暂停")
                            .font(NotchTypography.microBadge)
                    }
                    .foregroundStyle(Color.black.opacity(0.92))
                    .padding(.horizontal, 10)
                    .frame(height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(PulsePalette.coral)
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

    /// 已结束外部无头波次的轻量状态行胶囊触发器（默认折叠态 0 额外垂直高度）。
    /// 当下方交付条、告警条或停机归因条已展示醒目的「发评论返工」按钮时，隐藏此处重复按钮。
    private var hasInlineAlertExternalTaskReworkCTA: Bool {
        if !wave.isRunning,
           let receiptFollowUp = activeDeliveryReceipt?.followUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
           !receiptFollowUp.isEmpty {
            return true
        }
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
    private var settledExternalTaskReworkInlineTrigger: some View {
        if Self.shouldShowSettledExternalTaskReworkTrigger(for: wave),
           (isEditingFollowUpComment || !hasInlineAlertExternalTaskReworkCTA),
           let task = wave.externalTask {
            let trimmedTaskId = task.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
            let workspaceCwd = steeringWorkspaceCwd
            let resolvedCwd = workspaceCwd.isEmpty ? nil : workspaceCwd
            let busyKey = resolvedCwd ?? trimmedTaskId
            let isBusy = store.headlessControlBusyCwds.contains(busyKey)

            SettledExternalTaskReworkInlineButton(
                isActive: isEditingFollowUpComment,
                isBusy: isBusy,
                providerDisplayName: task.displayProviderName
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
            activateFollowUpCommentInput()
        }
    }

    // MARK: - Zone 4: 固定底部 34pt 交互槽（永远锚定在卡片底缘，绝不被 Zone 3 证据区挤掉）

    /// 左端紧凑两段模式切换胶囊：`[ 纠偏 | /btw ]`（外部任务为 `[ 评论 | /btw ]`），一眼看清两种模式并支持点按直切聚焦。
    @ViewBuilder
    private func dockLeadingModeSwitcher(
        isSettledExternal: Bool,
        onSelectPrimary: @escaping () -> Void,
        onSelectBtw: @escaping () -> Void
    ) -> some View {
        let labels = Self.dockModeSegmentLabels(isSettledExternal: isSettledExternal)
        let primaryActive = !isBtwModeActive
        let btwActive = isBtwModeActive

        HStack(spacing: 2) {
            Button(action: onSelectPrimary) {
                Text(labels.primary)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(primaryActive ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .frame(height: 20)
                    .background(
                        Capsule()
                            .fill(primaryActive ? PulsePalette.mattePillActive : Color.clear)
                    )
                    .fixedSize()
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help(isSettledExternal ? "切换为公开评论追问或返工模式" : "切换为插话纠偏模式（下次调工具自动插入）")

            Button(action: onSelectBtw) {
                Text(labels.sideAsk)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(btwActive ? PulsePalette.violet : PulsePalette.metaText)
                    .padding(.horizontal, 7)
                    .frame(height: 20)
                    .background(
                        Capsule()
                            .fill(btwActive ? PulsePalette.mattePillActive : Color.clear)
                    )
                    .fixedSize()
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help("切换为 /btw 旁路问答（仅查当前摘要，不打断任务也不发表公开评论）")
        }
        .padding(2)
        .frame(height: 24)
        .background(
            Capsule()
                .fill(PulsePalette.matteDrawer)
        )
        .fixedSize()
    }

    /// 无底栏卡片通过「问一句」展开的独立 `/btw` 单徽章（不伪造纠偏/评论兄妹段）。
    private var standaloneBtwModeBadge: some View {
        Text(Self.dockModeSegmentLabels(isSettledExternal: false).sideAsk)
            .font(.system(size: 11, weight: .medium, design: .monospaced))
            .foregroundStyle(PulsePalette.violet)
            .padding(.horizontal, 8)
            .frame(height: 20)
            .background(
                Capsule()
                    .fill(PulsePalette.mattePillActive)
            )
            .padding(2)
            .frame(height: 24)
            .background(
                Capsule()
                    .fill(PulsePalette.matteDrawer)
            )
            .fixedSize()
    }

    /// Stitch C-v3 底栏统一 24×24 圆形 `↑` 发送按钮（亮白可发态 / 哑光空态 / 迷你忙碌态）。
    @ViewBuilder
    private func dockCircularSendButton(
        canSend: Bool,
        isBusy: Bool,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(canSend ? PulsePalette.primaryText : PulsePalette.mattePillActive)
                if isBusy {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.6)
                        .frame(width: 10, height: 10)
                } else {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 11.5, weight: .bold))
                        .foregroundStyle(canSend ? PulsePalette.darkButtonLabel : PulsePalette.metaText)
                }
            }
            .frame(width: 24, height: 24)
            .contentShape(Circle())
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .disabled(!canSend)
        .opacity(canSend || isBusy ? 1.0 : 0.72)
        .accessibilityLabel(accessibilityLabel)
        .help(accessibilityLabel)
    }

    private func activateBtwMode(openStandalone: Bool) {
        if openStandalone {
            isStandaloneBtwComposerOpen = true
        }
        isBtwModeActive = true
        isEditingSoftSteering = false
        isEditingFollowUpComment = false
        isConfirmingHardBrake = false
        Task { @MainActor in
            focusedInlineField = .btwQuestion
            try? await Task.sleep(nanoseconds: 35_000_000)
            if isBtwModeActive && focusedInlineField != .btwQuestion {
                focusedInlineField = .btwQuestion
            }
        }
    }

    private func exitBtwMode(collapseStandalone: Bool = true) {
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            isBtwModeActive = false
            btwQuestionText = ""
            if collapseStandalone {
                isStandaloneBtwComposerOpen = false
            }
            if focusedInlineField == .btwQuestion {
                focusedInlineField = nil
            }
        }
        store.setInlineInputActive(id: "btw-input-\(wave.id)", active: false)
    }

    private func handleBtwEscape() {
        if store.btwSession(for: wave.id)?.isInFlight == true {
            store.cancelBtwAsk(waveId: wave.id)
        } else {
            exitBtwMode(collapseStandalone: true)
        }
    }

    private func submitBtwQuestion() {
        let trimmed = btwQuestionText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        store.submitBtwAsk(
            waveId: wave.id,
            sessionId: btwResolvedSessionId,
            question: trimmed
        )
        btwQuestionText = ""
        if focusedInlineField == .btwQuestion {
            focusedInlineField = nil
        }
    }

    @ViewBuilder
    private var btwSideAskStripSlot: some View {
        if let btwSession = store.btwSession(for: wave.id), btwSession.isVisible {
            BtwSideAskStrip(
                session: btwSession,
                canConvertToSteering: canConvertBtwToSteering,
                isAnimating: !reduceMotion && store.isExpanded && store.visualExpanded,
                onDismiss: {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        store.dismissBtwSession(waveId: wave.id)
                        if btwQuestionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            isStandaloneBtwComposerOpen = false
                            if Self.shouldShowSettledBtwTrigger(for: wave, isStalled: statusKind == .stalled) {
                                isBtwModeActive = false
                            }
                        }
                    }
                },
                onCancel: {
                    store.cancelBtwAsk(waveId: wave.id)
                },
                onCopyAnswer: { answer in
                    store.copyToClipboard(answer, toast: "已复制 ✓")
                },
                onCopyFallback: { prompt in
                    store.copyToClipboard(prompt, toast: "已复制带上下文提问 ✓")
                },
                onOpenModelSettings: {
                    store.openModelsSettingsForBtw()
                },
                onRetry: { question in
                    store.submitBtwAsk(
                        waveId: wave.id,
                        sessionId: btwResolvedSessionId,
                        question: question
                    )
                },
                onConvertToSteering: { question in
                    let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isBtwModeActive = false
                        isStandaloneBtwComposerOpen = false
                        if !trimmed.isEmpty {
                            softSteeringText = trimmed
                        }
                        activateLiveSteeringInput()
                    }
                },
                onFocusFollowUp: {
                    let isStandalone = Self.shouldShowSettledBtwTrigger(for: wave, isStalled: statusKind == .stalled)
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        activateBtwMode(openStandalone: isStandalone)
                    }
                }
            )
            .transition(.opacity)
        }
    }

    @ViewBuilder
    private func btwCommandDock(isSettledExternal: Bool, isStandalone: Bool) -> some View {
        let trimmedQuestion = btwQuestionText.trimmingCharacters(in: .whitespacesAndNewlines)
        let isInFlight = store.btwSession(for: wave.id)?.isInFlight == true
        let canSubmit = !trimmedQuestion.isEmpty
        let microBadgeText = isSettledExternal ? "仅旁路 · 不发表公开评论" : "仅旁路 · 不打断任务"
        let placeholderText: String = {
            if isStandalone {
                return "旁路问一句，仅查当前摘要…"
            } else if isSettledExternal {
                return "旁路问一句，不发表公开评论…"
            } else {
                return "旁路问一句，不打断当前任务…"
            }
        }()

        let isBtwFocused = focusedInlineField == .btwQuestion || !trimmedQuestion.isEmpty

        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Circle()
                    .fill(PulsePalette.violet)
                    .frame(width: 4, height: 4)
                Text(microBadgeText)
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.violet.opacity(0.92))
                    .lineLimit(1)
                Spacer(minLength: 4)
            }
            .padding(.horizontal, 2)

            HStack(spacing: 6) {
                if isStandalone {
                    standaloneBtwModeBadge
                } else {
                    dockLeadingModeSwitcher(
                        isSettledExternal: isSettledExternal,
                        onSelectPrimary: {
                            exitBtwMode(collapseStandalone: false)
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                if isSettledExternal {
                                    activateFollowUpCommentInput()
                                } else {
                                    activateLiveSteeringInput()
                                }
                            }
                        },
                        onSelectBtw: {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                activateBtwMode(openStandalone: false)
                            }
                        }
                    )
                }

                TextField(
                    "",
                    text: $btwQuestionText,
                    prompt: Text(placeholderText)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundColor(PulsePalette.metaText)
                )
                .labelsHidden()
                .accessibilityLabel(placeholderText)
                .textFieldStyle(.plain)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .focused($focusedInlineField, equals: .btwQuestion)
                .onSubmit {
                    guard canSubmit else { return }
                    submitBtwQuestion()
                }
                .onExitCommand {
                    handleBtwEscape()
                }
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)

                dockCircularSendButton(
                    canSend: canSubmit,
                    isBusy: isInFlight,
                    accessibilityLabel: "问一句"
                ) {
                    guard canSubmit else { return }
                    submitBtwQuestion()
                }

                if isStandalone {
                    Button {
                        exitBtwMode(collapseStandalone: true)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(PulsePalette.secondaryText)
                            .frame(width: 22, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("收起 /btw 旁路问答（Esc）")
                }
            }
            .padding(.horizontal, 6)
            .frame(minHeight: 36)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(isBtwFocused ? PulsePalette.matteDockFocused : PulsePalette.matteDock)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(
                        isBtwFocused
                            ? PulsePalette.violet.opacity(0.42)
                            : Color(agentPulseHex: 0xE2EAF8).opacity(0.08),
                        lineWidth: 0.75
                    )
            )
        }
    }

    private func activateLiveSteeringInput() {
        store.setInlineInputActive(id: "headless-\(wave.id)", active: true)
        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
            isConfirmingHardBrake = false
            isEditingSoftSteering = true
        }
        installInlinePasteKeyMonitorIfNeeded()
        Task { @MainActor in
            focusedInlineField = .softSteering
            try? await Task.sleep(nanoseconds: 35_000_000)
            if isEditingSoftSteering && focusedInlineField != .softSteering {
                focusedInlineField = .softSteering
            }
        }
    }

    private func activateFollowUpCommentInput() {
        store.setInlineInputActive(id: "headless-\(wave.id)", active: true)
        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
            isEditingFollowUpComment = true
        }
        installInlinePasteKeyMonitorIfNeeded()
        Task { @MainActor in
            focusedInlineField = .followUpComment
            try? await Task.sleep(nanoseconds: 35_000_000)
            if isEditingFollowUpComment && focusedInlineField != .followUpComment {
                focusedInlineField = .followUpComment
            }
        }
    }

    @ViewBuilder
    private var pinnedBottomCommandDock: some View {
        let isStalled = statusKind == .stalled
        if (wave.isRunning || isStalled) && wave.supportsLiveSteering {
            if isBtwModeActive {
                btwCommandDock(isSettledExternal: false, isStandalone: false)
            } else {
                liveSteeringBottomDock(isStalled: isStalled)
            }
        } else if Self.shouldShowSettledExternalTaskReworkTrigger(for: wave), let task = wave.externalTask {
            if isBtwModeActive {
                btwCommandDock(isSettledExternal: true, isStandalone: false)
            } else {
                settledReworkBottomDock(task: task)
            }
        } else if isStandaloneBtwComposerOpen {
            btwCommandDock(isSettledExternal: false, isStandalone: true)
        }
    }

    @ViewBuilder
    private func liveSteeringBottomDock(isStalled: Bool) -> some View {
        let workspaceCwd = steeringWorkspaceCwd
        let resolvedSessionId = steeringSessionId
        let isBusy = !workspaceCwd.isEmpty && store.isSteeringBusy(cwd: workspaceCwd, sessionId: resolvedSessionId)
        let trimmedSteering = softSteeringText.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = !workspaceCwd.isEmpty && (!trimmedSteering.isEmpty || !softSteeringAttachments.isEmpty) && !isBusy
        let placeholder = isStalled
            ? "输入纠偏指令，发给卡住任务或排队插入…"
            : "输入新要求，下次调工具自动插入…"
        let submitLabel = isStalled ? "发纠偏" : "发送"
        let isInputActive = isEditingSoftSteering
            || focusedInlineField == .softSteering
            || !trimmedSteering.isEmpty
            || !softSteeringAttachments.isEmpty

        if isConfirmingHardBrake && wave.canHardBrakeSteering {
            HStack(spacing: 8) {
                Text("AI 下次调工具时立即拦停并汇报现状？")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if statusKind == .stalled {
                    Button {
                        guard !workspaceCwd.isEmpty, !isBusy else { return }
                        store.enqueueHeadlessSteering(
                            cwd: workspaceCwd,
                            sessionId: resolvedSessionId,
                            mode: .hardBrake,
                            message: "检测到卡死，已发送温和终止信号并请求立即暂停汇报现状",
                            terminateStalledProcess: true,
                            onResult: { ok in
                                guard ok else { return }
                                isConfirmingHardBrake = false
                                isSteeringMenuExpanded = false
                            }
                        )
                    } label: {
                        Text("急停并结束卡死进程")
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.coral)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.coral.opacity(0.14))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(workspaceCwd.isEmpty || isBusy)
                    .help("向确认卡死的子进程发送 SIGTERM（绝不 SIGKILL），同时排队急停指令")
                }

                Button {
                    guard !workspaceCwd.isEmpty, !isBusy else { return }
                    store.enqueueHeadlessSteering(
                        cwd: workspaceCwd,
                        sessionId: resolvedSessionId,
                        mode: .hardBrake,
                        message: "请立即停止当前方向的改动，切勿提交或推送，先汇报现状",
                        onResult: { ok in
                            guard ok else { return }
                            isConfirmingHardBrake = false
                            isSteeringMenuExpanded = false
                        }
                    )
                } label: {
                    HStack(spacing: 4) {
                        if isBusy {
                            ProgressView()
                                .controlSize(.mini)
                                .scaleEffect(0.6)
                                .frame(width: 9, height: 9)
                        }
                        Text("确认暂停")
                            .font(NotchTypography.microBadgeMedium)
                    }
                    .foregroundStyle(Color.black.opacity(0.92))
                    .padding(.horizontal, 10)
                    .frame(height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(PulsePalette.coral)
                    )
                    .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .disabled(workspaceCwd.isEmpty || isBusy)

                Button {
                    guard !workspaceCwd.isEmpty, !isBusy else { return }
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isConfirmingHardBrake = false
                        isSteeringMenuExpanded = false
                    }
                    store.forceSettleSession(
                        cwd: workspaceCwd,
                        sessionId: resolvedSessionId,
                        reason: "user_marked_finished_from_pause_confirm"
                    )
                } label: {
                    Text("标为已结束")
                        .font(NotchTypography.microBadgeMedium)
                        .lineLimit(1)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .frame(height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.white.opacity(0.06))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .disabled(workspaceCwd.isEmpty || isBusy)
                .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                .help("若远端任务其实已经结束但本地仍在空转，直接收口本地状态")

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        isConfirmingHardBrake = false
                    }
                } label: {
                    Text("取消")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 24)
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 36)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.coral.opacity(0.10))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(PulsePalette.coral.opacity(0.28), lineWidth: 0.75)
            )
        } else if let pending = wave.pendingHeadlessSteering {
            let isHardBrake = pending.mode == .hardBrake
            let tint = isHardBrake ? PulsePalette.coral : PulsePalette.amber
            let trimmedMsg = pending.message.trimmingCharacters(in: .whitespacesAndNewlines)
            let canExpandMsg = trimmedMsg.count > 36 || trimmedMsg.contains("\n")

            HStack(alignment: isQueuedSteeringExpanded ? .top : .center, spacing: 6) {
                Text(isHardBrake ? "已排队拦停" : "已排队插话")
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(tint)
                    .fixedSize()

                if !trimmedMsg.isEmpty {
                    if canExpandMsg {
                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                                isQueuedSteeringExpanded.toggle()
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(trimmedMsg)
                                    .font(NotchTypography.rowSecondary)
                                    .foregroundStyle(PulsePalette.bodyText)
                                    .lineLimit(isQueuedSteeringExpanded ? nil : 2)
                                    .truncationMode(.tail)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)

                                Text(isQueuedSteeringExpanded ? "收起 ⌃" : "展开 ⌄")
                                    .font(NotchTypography.microBadge)
                                    .foregroundStyle(tint.opacity(0.85))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help(trimmedMsg)
                    } else {
                        Text(trimmedMsg)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                            .help(trimmedMsg)
                    }
                }

                Spacer(minLength: 4)

                if Self.shouldShowHardBrakeUpgradeInPendingStrip(for: wave, pending: pending) {
                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            isConfirmingHardBrake = true
                        }
                    } label: {
                        Text("升级暂停")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.coral)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.coral.opacity(0.16))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(workspaceCwd.isEmpty || isBusy)
                }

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
                        Text("撤回")
                            .font(NotchTypography.microBadgeMedium)
                    }
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .frame(height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(0.08))
                    )
                    .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
                .disabled(workspaceCwd.isEmpty || isBusy)

                if isHardBrake {
                    Button {
                        store.forceSettleSession(
                            cwd: workspaceCwd,
                            sessionId: resolvedSessionId,
                            reason: "user_marked_finished_from_pending_brake"
                        )
                    } label: {
                        Text("标为已结束")
                            .font(NotchTypography.microBadgeMedium)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.06))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(workspaceCwd.isEmpty || isBusy)
                    .opacity((workspaceCwd.isEmpty || isBusy) ? 0.5 : 1.0)
                    .help("若网页或远端任务已停止，直接结束本地运行态并清空排队指令")
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 36)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(tint.opacity(0.10))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(tint.opacity(0.26), lineWidth: 0.75)
            )
        } else {
            VStack(alignment: .leading, spacing: 5) {
                if !softSteeringAttachments.isEmpty {
                    inlineAttachmentThumbnailStrip(softSteeringAttachments) { attachment in
                        removeSoftSteeringAttachment(attachment)
                    }
                    .transition(.opacity)
                }

                HStack(spacing: 6) {
                    dockLeadingModeSwitcher(
                        isSettledExternal: false,
                        onSelectPrimary: {
                            activateLiveSteeringInput()
                        },
                        onSelectBtw: {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                activateBtwMode(openStandalone: false)
                            }
                        }
                    )

                    if isInputActive {
                        TextField(
                            "",
                            text: $softSteeringText,
                            prompt: Text(placeholder)
                                .font(.system(size: 12, weight: .regular))
                                .foregroundColor(PulsePalette.metaText)
                        )
                        .labelsHidden()
                        .accessibilityLabel(placeholder)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .focused($focusedInlineField, equals: .softSteering)
                        .onSubmit {
                            guard canSend else { return }
                            submitSoftSteering(
                                workspaceCwd: workspaceCwd,
                                resolvedSessionId: resolvedSessionId,
                                message: trimmedSteering
                            )
                        }
                        .onExitCommand {
                            cancelSoftSteering()
                        }
                        .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                    } else {
                        Button {
                            activateLiveSteeringInput()
                        } label: {
                            HStack(spacing: 6) {
                                Text(placeholder)
                                    .font(.system(size: 12, weight: .regular))
                                    .foregroundStyle(PulsePalette.metaText)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                if isBusy {
                                    Text("后台投递中…")
                                        .font(NotchTypography.microBadge)
                                        .foregroundStyle(PulsePalette.metaText)
                                        .fixedSize()
                                }
                            }
                            .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("点击输入插话指令（AI 下次调工具时自动插入，不中断当前步骤）")
                    }

                    inlineImageAttachmentButton(
                        hasAttachments: !softSteeringAttachments.isEmpty,
                        isBusy: isBusy
                    ) {
                        activateLiveSteeringInput()
                        handleAddInlineImage(for: .softSteering)
                    }

                    dockCircularSendButton(
                        canSend: canSend,
                        isBusy: isBusy,
                        accessibilityLabel: submitLabel
                    ) {
                        guard canSend else { return }
                        submitSoftSteering(
                            workspaceCwd: workspaceCwd,
                            resolvedSessionId: resolvedSessionId,
                            message: trimmedSteering
                        )
                    }

                    if wave.canHardBrakeSteering {
                        SchemeAPausePillButton(
                            isDisabled: workspaceCwd.isEmpty || isBusy,
                            helpText: "不强杀进程，下次调工具时安全拦停并汇报现状"
                        ) {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                isConfirmingHardBrake = true
                                isEditingSoftSteering = false
                            }
                        }
                    }
                }
                .padding(.horizontal, 6)
                .frame(minHeight: 36)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(isInputActive ? PulsePalette.matteDockFocused : PulsePalette.matteDock)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(
                            Color(agentPulseHex: 0xE2EAF8).opacity(isInputActive ? 0.16 : 0.08),
                            lineWidth: 0.75
                        )
                )
            }
        }
    }

    @ViewBuilder
    private func settledReworkBottomDock(task: ExternalTaskContext) -> some View {
        let trimmedIssueId = task.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
        let workspaceCwd = steeringWorkspaceCwd
        let resolvedCwd = workspaceCwd.isEmpty ? nil : workspaceCwd
        let busyKey = resolvedCwd ?? trimmedIssueId
        let isBusy = store.headlessControlBusyCwds.contains(busyKey)
        let trimmedComment = followUpCommentText.trimmingCharacters(in: .whitespacesAndNewlines)
        let canPost = (!trimmedComment.isEmpty || !followUpCommentAttachments.isEmpty) && !isBusy
        let resolvedProvider = task.resolvedProvider
            ?? owningWorkspace?.externalTaskProvider
            ?? store.selectedWorkspace?.externalTaskProvider
            ?? "external"
        let providerDisplayName = task.displayProviderName
        let issueIdent = task.identifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTarget = (issueIdent?.isEmpty == false) ? issueIdent! : providerDisplayName
        let isCommentInputActive = isEditingFollowUpComment
            || focusedInlineField == .followUpComment
            || !trimmedComment.isEmpty
            || !followUpCommentAttachments.isEmpty
        let showPublicHint = isCommentInputActive

        VStack(alignment: .leading, spacing: 4) {
            if showPublicHint {
                Text("发送后将公开发表到 \(displayTarget) 评论区并触发 AI 重跑")
                    .font(NotchTypography.microBadge)
                    .foregroundStyle(PulsePalette.amber.opacity(0.92))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.horizontal, 2)
                    .transition(.opacity)
            }

            if !followUpCommentAttachments.isEmpty {
                inlineAttachmentThumbnailStrip(followUpCommentAttachments) { attachment in
                    removeFollowUpCommentAttachment(attachment)
                }
                .transition(.opacity)
            }

            HStack(spacing: 6) {
                dockLeadingModeSwitcher(
                    isSettledExternal: true,
                    onSelectPrimary: {
                        activateFollowUpCommentInput()
                    },
                    onSelectBtw: {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            activateBtwMode(openStandalone: false)
                        }
                    }
                )

                if isCommentInputActive {
                    TextField(
                        "",
                        text: $followUpCommentText,
                        prompt: Text("写评论追问或返工要求…")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundColor(PulsePalette.metaText)
                    )
                    .labelsHidden()
                    .accessibilityLabel("写评论追问或返工要求…")
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .focused($focusedInlineField, equals: .followUpComment)
                    .onSubmit {
                        guard canPost else { return }
                        submitFollowUpComment(
                            provider: resolvedProvider,
                            issueId: trimmedIssueId,
                            cwd: resolvedCwd,
                            content: trimmedComment
                        )
                    }
                    .onExitCommand {
                        cancelFollowUpComment()
                    }
                    .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                } else {
                    Button {
                        activateFollowUpCommentInput()
                    } label: {
                        HStack(spacing: 6) {
                            Text("写评论追问或返工要求…")
                                .font(.system(size: 12, weight: .regular))
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if isBusy {
                                Text("后台投递中…")
                                    .font(NotchTypography.microBadge)
                                    .foregroundStyle(PulsePalette.metaText)
                                    .fixedSize()
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("点击输入评论并触发 AI 跟进")
                }

                inlineImageAttachmentButton(
                    hasAttachments: !followUpCommentAttachments.isEmpty,
                    isBusy: isBusy
                ) {
                    activateFollowUpCommentInput()
                    handleAddInlineImage(for: .followUpComment)
                }

                dockCircularSendButton(
                    canSend: canPost,
                    isBusy: isBusy,
                    accessibilityLabel: "发评论"
                ) {
                    guard canPost else { return }
                    submitFollowUpComment(
                        provider: resolvedProvider,
                        issueId: trimmedIssueId,
                        cwd: resolvedCwd,
                        content: trimmedComment
                    )
                }
            }
            .padding(.horizontal, 6)
            .frame(minHeight: 36)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(isCommentInputActive ? PulsePalette.matteDockFocused : PulsePalette.matteDock)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(
                        Color(agentPulseHex: 0xE2EAF8).opacity(isCommentInputActive ? 0.16 : 0.08),
                        lineWidth: 0.75
                    )
            )
        }
    }

    @ViewBuilder
    private var headlessRunningControlStrip: some View {
        let workspaceCwd = steeringWorkspaceCwd
        let resolvedSessionId = steeringSessionId
        let isBusy = !workspaceCwd.isEmpty && store.isSteeringBusy(cwd: workspaceCwd, sessionId: resolvedSessionId)
        let canLiveSteer = Self.shouldShowUnifiedLiveSteeringTriggers(for: wave)

        if wave.isRunning, let pending = wave.pendingHeadlessSteering {
            VStack(alignment: .leading, spacing: 6) {
                pendingSteeringStrip(
                    pending: pending,
                    workspaceCwd: workspaceCwd,
                    resolvedSessionId: resolvedSessionId,
                    isBusy: isBusy
                )
                if isConfirmingHardBrake && wave.canHardBrakeSteering && pending.mode != .hardBrake {
                    hardBrakeConfirmationRow(
                        workspaceCwd: workspaceCwd,
                        resolvedSessionId: resolvedSessionId,
                        isBusy: isBusy
                    )
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.white.opacity(0.04))
                    )
                }
            }
        } else if wave.isRunning,
                  (isEditingSoftSteering && wave.canSoftInjectSteering)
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
        } else if isSteeringMenuExpanded && Self.shouldShowMoreActionsTrigger(for: wave) {
            HStack(spacing: 6) {
                Text("任务操作")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()

                if canLiveSteer && wave.canSoftInjectSteering {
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

                if canLiveSteer && wave.canHardBrakeSteering {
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
                            softSteeringText = ""
                            clearSoftSteeringAttachments(deleteManagedTempFiles: true)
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
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkElevatedFill)
            )
            .transition(.opacity)
        }
    }

    @ViewBuilder
    private var headlessSettledCommentStrip: some View {
        if Self.shouldShowSettledExternalTaskReworkTrigger(for: wave),
           isEditingFollowUpComment,
           let task = wave.externalTask {
            let trimmedIssueId = task.issueId.trimmingCharacters(in: .whitespacesAndNewlines)
            let workspaceCwd = steeringWorkspaceCwd
            let resolvedCwd = workspaceCwd.isEmpty ? nil : workspaceCwd
            let busyKey = resolvedCwd ?? trimmedIssueId
            let isBusy = store.headlessControlBusyCwds.contains(busyKey)
            let trimmedComment = followUpCommentText.trimmingCharacters(in: .whitespacesAndNewlines)
            let canPost = (!trimmedComment.isEmpty || !followUpCommentAttachments.isEmpty) && !isBusy
            let resolvedProvider = task.resolvedProvider
                ?? owningWorkspace?.externalTaskProvider
                ?? store.selectedWorkspace?.externalTaskProvider
                ?? "external"
            let providerDisplayName = task.displayProviderName

            let issueId: String? = {
                let ident = task.identifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return ident.isEmpty ? nil : ident
            }()

            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 4) {
                    Image(systemName: "exclamationmark.bubble")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.amber)

                    Text("发送后将公开发表到 \(issueId ?? providerDisplayName) 评论区并触发 AI 重跑")
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.amber)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                HStack(spacing: 5) {
                    TextField("输入返工说明（支持 ⌘V 贴图），将发表评论并触发重跑", text: $followUpCommentText)
                        .textFieldStyle(.plain)
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.primaryText)
                        .focused($focusedInlineField, equals: .followUpComment)
                        .onSubmit {
                            guard canPost else { return }
                            submitFollowUpComment(
                                provider: resolvedProvider,
                                issueId: trimmedIssueId,
                                cwd: resolvedCwd,
                                content: trimmedComment
                            )
                        }
                        .onExitCommand {
                            cancelFollowUpComment()
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .frame(maxWidth: .infinity)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.silkInk.opacity(0.65))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(PulsePalette.hairline, lineWidth: 0.5)
                        )

                    inlineImageAttachmentButton(
                        hasAttachments: !followUpCommentAttachments.isEmpty,
                        isBusy: isBusy
                    ) {
                        handleAddInlineImage(for: .followUpComment)
                    }

                    Button {
                        guard canPost else { return }
                        submitFollowUpComment(
                            provider: resolvedProvider,
                            issueId: trimmedIssueId,
                            cwd: resolvedCwd,
                            content: trimmedComment
                        )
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
                        cancelFollowUpComment()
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

                if !followUpCommentAttachments.isEmpty {
                    inlineAttachmentThumbnailStrip(followUpCommentAttachments) { attachment in
                        removeFollowUpCommentAttachment(attachment)
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkSubFill)
            )
            .onAppear {
                installInlinePasteKeyMonitorIfNeeded()
            }
        }
    }

    @ViewBuilder
    private func inlineImageAttachmentButton(
        hasAttachments: Bool,
        isBusy: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: "paperclip")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(
                    hasAttachments
                        ? PulsePalette.sky
                        : PulsePalette.secondaryText
                )
                .frame(width: 24, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.055))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(PulsePalette.hairline, lineWidth: 0.5)
                )
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isBusy)
        .opacity(isBusy ? 0.45 : 1.0)
        .help("添加本地文件或图片（支持 ⌘V 粘贴截图）")
        .accessibilityLabel("添加文件或图片附件")
    }

    @ViewBuilder
    private func inlineAttachmentThumbnailStrip(
        _ attachments: [CommentImageAttachment],
        onRemove: @escaping (CommentImageAttachment) -> Void
    ) -> some View {
        let imageCount = attachments.filter(\.isImage).count
        let countLabel: String = {
            if imageCount == attachments.count {
                return "已附 \(attachments.count) 张图"
            } else if imageCount == 0 {
                return "已附 \(attachments.count) 个文件"
            } else {
                return "已附 \(attachments.count) 个附件"
            }
        }()

        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(attachments) { attachment in
                        CommentAttachmentThumbnailItem(attachment: attachment) {
                            onRemove(attachment)
                        }
                    }
                }
                .padding(.vertical, 2)
            }
            .frame(height: 34)

            Text(countLabel)
                .font(NotchTypography.rowSecondary)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize()
        }
    }

    private func submitFollowUpComment(
        provider: String,
        issueId: String,
        cwd: String?,
        content: String
    ) {
        let submittedText = content
        let submittedAttachments = followUpCommentAttachments
        let attachmentPaths = submittedAttachments.map(\.filePath)

        // 乐观 0ms 释放输入锁与焦点，并用统一 contentResize 弹簧收合底栏，与外框高度缩放同步完成。
        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
            followUpCommentText = ""
            followUpCommentAttachments = []
            isEditingFollowUpComment = false
            if focusedInlineField == .followUpComment {
                focusedInlineField = nil
            }
        }
        store.setInlineInputActive(id: "headless-\(wave.id)", active: false)
        removeInlinePasteKeyMonitorIfUnused()

        var callbackFired = false
        store.postOrchestratorComment(
            provider: provider,
            issueId: issueId,
            cwd: cwd,
            content: content,
            attachments: attachmentPaths,
            onResult: { ok in
                callbackFired = true
                guard !ok else { return }
                if Self.shouldRestoreDraftAfterFailure(
                    currentText: followUpCommentText,
                    currentAttachmentCount: followUpCommentAttachments.count
                ) {
                    followUpCommentText = submittedText
                    followUpCommentAttachments = submittedAttachments
                    store.showToast("评论发送失败，草稿已保留")
                }
            }
        )

        if !callbackFired {
            store.showToast(
                Self.optimisticSubmissionToast(
                    isComment: true,
                    attachmentCount: attachmentPaths.count,
                    allImages: submittedAttachments.allSatisfy(\.isImage)
                )
            )
        }
    }

    private func cancelFollowUpComment() {
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            isEditingFollowUpComment = false
            followUpCommentText = ""
            clearFollowUpCommentAttachments(deleteManagedTempFiles: true)
        }
        removeInlinePasteKeyMonitorIfUnused()
    }

    private func removeFollowUpCommentAttachment(_ attachment: CommentImageAttachment) {
        followUpCommentAttachments.removeAll { $0.id == attachment.id }
        CommentImageAttachmentStore.removeManagedTempFile(attachment)
    }

    private func clearFollowUpCommentAttachments(deleteManagedTempFiles: Bool) {
        guard !followUpCommentAttachments.isEmpty else { return }
        if deleteManagedTempFiles {
            CommentImageAttachmentStore.removeManagedTempFiles(followUpCommentAttachments)
        }
        followUpCommentAttachments = []
    }

    private func attachmentCount(for target: InlineInputField) -> Int {
        switch target {
        case .softSteering: return softSteeringAttachments.count
        case .followUpComment: return followUpCommentAttachments.count
        case .btwQuestion: return 0
        }
    }

    private func appendAttachment(_ attachment: CommentImageAttachment, for target: InlineInputField) {
        switch target {
        case .softSteering:
            softSteeringAttachments.append(attachment)
        case .followUpComment:
            followUpCommentAttachments.append(attachment)
        case .btwQuestion:
            // /btw 旁路问答为纯文本模式，不支持附加图片
            break
        }
    }

    private func isEditingInlineField(_ target: InlineInputField) -> Bool {
        switch target {
        case .softSteering: return isEditingSoftSteering
        case .followUpComment: return isEditingFollowUpComment
        case .btwQuestion: return isBtwModeActive
        }
    }

    private func handleAddInlineImage(for target: InlineInputField) {
        let remaining = CommentImageAttachmentStore.maxAttachments - attachmentCount(for: target)
        guard remaining > 0 else {
            store.showToast("最多支持附加 \(CommentImageAttachmentStore.maxAttachments) 个附件")
            return
        }

        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.prompt = "添加附件"
        panel.message = target == .softSteering
            ? "选择要随纠偏指令引用的文件或图片（最多 \(CommentImageAttachmentStore.maxAttachments) 个，单个不超过 20 MB）"
            : "选择要随评论附带的文件或图片（最多 \(CommentImageAttachmentStore.maxAttachments) 个，单个不超过 20 MB）"
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 4)

        store.setModalPickerPresenting(true)
        NSApp.activate(ignoringOtherApps: true)
        panel.begin { response in
            Task { @MainActor in
                defer {
                    store.setModalPickerPresenting(false)
                    if isEditingInlineField(target) {
                        focusedInlineField = target
                    }
                }
                guard response == .OK else { return }
                let available = max(0, CommentImageAttachmentStore.maxAttachments - attachmentCount(for: target))
                guard available > 0 else {
                    store.showToast("最多支持附加 \(CommentImageAttachmentStore.maxAttachments) 个附件")
                    return
                }
                var addedCount = 0
                var rejectedCount = 0
                for url in panel.urls.prefix(available) {
                    if let staged = CommentImageAttachmentStore.stageLocalAttachmentFile(url) {
                        appendAttachment(staged, for: target)
                        addedCount += 1
                    } else {
                        rejectedCount += 1
                    }
                }
                if panel.urls.count > available {
                    store.showToast("已按上限 \(CommentImageAttachmentStore.maxAttachments) 个截取前 \(available) 个附件")
                } else if rejectedCount > 0 && addedCount == 0 {
                    store.showToast("所选文件不可读取、为空或超过 20 MB 上限")
                } else if rejectedCount > 0 {
                    store.showToast("已附加 \(addedCount) 个，\(rejectedCount) 个不可用或超限")
                }
            }
        }
    }

    private func installInlinePasteKeyMonitorIfNeeded() {
        guard inlinePasteKeyMonitor == nil else { return }
        inlinePasteKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { event in
            guard event.window?.isKeyWindow == true,
                  event.window?.firstResponder is NSTextView else {
                return event
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let isVKey = event.charactersIgnoringModifiers?.lowercased() == "v" || event.keyCode == 9
            guard flags == .command, isVKey else {
                return event
            }
            let consumed = MainActor.assumeIsolated { () -> Bool in
                let activeTarget: InlineInputField?
                if !isBtwModeActive, isEditingSoftSteering, focusedInlineField == .softSteering {
                    activeTarget = .softSteering
                } else if !isBtwModeActive, isEditingFollowUpComment, focusedInlineField == .followUpComment {
                    activeTarget = .followUpComment
                } else {
                    activeTarget = nil
                }
                guard let activeTarget else {
                    return false
                }
                if attachmentCount(for: activeTarget) >= CommentImageAttachmentStore.maxAttachments {
                    if CommentImageAttachmentStore.pasteboardContainsImage() {
                        store.showToast("最多支持附加 \(CommentImageAttachmentStore.maxAttachments) 个附件")
                        return true
                    }
                    return false
                }
                guard let attachment = CommentImageAttachmentStore.pasteImageFromPasteboard() else {
                    return false
                }
                appendAttachment(attachment, for: activeTarget)
                return true
            }
            return consumed ? nil : event
        }
    }

    private func removeInlinePasteKeyMonitorIfUnused() {
        if !isEditingSoftSteering && !isEditingFollowUpComment {
            removeInlinePasteKeyMonitor()
        }
    }

    private func removeInlinePasteKeyMonitor() {
        if let inlinePasteKeyMonitor {
            NSEvent.removeMonitor(inlinePasteKeyMonitor)
            self.inlinePasteKeyMonitor = nil
        }
    }

    // MARK: - ②.5 运行中进度广播（v1.0）

    private static func strippingOuterQuotes(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let pairs: [(Character, Character)] = [("“", "”"), ("\"", "\""), ("「", "」")]
        for (open, close) in pairs {
            if trimmed.count >= 2, trimmed.first == open, trimmed.last == close {
                let inner = String(trimmed.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
                return inner.isEmpty ? trimmed : inner
            }
        }
        return trimmed
    }

    @ViewBuilder
    private func progressNoteBlock(asHeroIntent: Bool = false) -> some View {
        if wave.isRunning,
           let rawNote = wave.liveProgressNote?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawNote.isEmpty {
            let strippedNote = Self.strippingOuterQuotes(rawNote)
            let canExpand = strippedNote.count > 72 || strippedNote.components(separatedBy: "\n").count > 3
            progressNoteContent(
                noteText: strippedNote,
                asHeroIntent: asHeroIntent,
                canExpand: canExpand
            )
        }
    }

    @ViewBuilder
    private func progressNoteContent(
        noteText: String,
        asHeroIntent: Bool,
        canExpand: Bool = false
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            InlineCopyableText(
                text: noteText,
                baseFont: NotchTypography.subagentDetail,
                baseColor: asHeroIntent ? PulsePalette.primaryText : PulsePalette.secondaryText,
                monoFont: .system(size: 12, weight: .medium, design: .monospaced),
                tokenColor: PulsePalette.sky,
                nsBaseFont: NSFont.systemFont(ofSize: 12, weight: .regular),
                nsMonoFont: NSFont.monospacedSystemFont(ofSize: 12, weight: .medium),
                lineLimit: isProgressExpanded ? nil : 3,
                lineSpacing: 3.0,
                includeQuotes: true,
                onCopyToken: { token in
                    store.copyToClipboard(token, toast: "已复制 \(token)")
                }
            )
            .frame(maxWidth: .infinity, alignment: .leading)

            if canExpand {
                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                        isProgressExpanded.toggle()
                    }
                } label: {
                    Text(isProgressExpanded ? "收起 ⌃" : "展开 ⌄")
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.metaText.opacity(0.85))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help(isProgressExpanded ? "收起完整进度说明" : "点击展开完整进度说明")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - ③ 内嵌告警条（红/琥珀左竖线 + 一句具体原因 + 可选复制纠偏指令）
    //
    // v0.8：不再在「最近任务」列表上方独立渲染一块占满屏幕的干预大卡。
    // 告警就贴在焦点卡内部，紧凑到只占一行高；没有告警时零占位。

    static func resolveFinishedAlertStripContent(
        wave: WorkWave,
        alertBannerFallback: String? = nil,
        guidanceFallback: SteeringGuidance? = nil,
        repeatedFailureText: String? = nil
    ) -> (reason: String, isCritical: Bool, steeringPrompt: String?)? {
        guard !wave.isRunning,
              wave.deliveryReceipt == nil,
              !(wave.stopAttribution?.isLlmFault == true) else {
            return nil
        }
        let resolvedKind = resolveStatusKind(for: wave)
        guard !isSettledCompletedWave(wave, kind: resolvedKind) else {
            return nil
        }
        // 避免与顶层 UnifiedAlertPanel 叠出两条一模一样的卡住/告警红框
        guard !shouldShowUnifiedRunningAlerts(for: wave, kind: resolvedKind) else {
            return nil
        }
        _ = (alertBannerFallback, guidanceFallback)

        let cleanNonEmpty: (String?) -> String? = { raw in
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else { return nil }
            return trimmed
        }

        let ownBanner = cleanNonEmpty(wave.activeAlertBanner).flatMap { banner in
            (resolvedKind != .stalled && isRuntimeStallOrWaitingText(banner)) ? nil : banner
        }
        let ownGuidance = wave.steeringGuidance.flatMap { g -> SteeringGuidance? in
            if resolvedKind != .stalled && isRuntimeStallOrWaitingText(g.headline) {
                return nil
            }
            return g
        }

        let reason: String? = {
            if let ownBanner { return ownBanner }
            if let headline = cleanNonEmpty(ownGuidance?.headline) { return headline }
            switch resolvedKind {
            case .stalled: return "当前步骤长时间无响应"
            case .waitingUser: return "等待你确认操作"
            case .failingLoop: return repeatedFailureText ?? "同一报错反复重试"
            case .aborted: return "任务已中断"
            case .executingTool, .thinking, .compacting, .running,
                 .verifiedPass, .sandboxBlocked, .unverifiedMutation, .failingExit,
                 .llmStopError, .llmSilentStop, .done:
                return nil
            }
        }()
        guard let reason else { return nil }

        let bannerCritical: Bool = {
            switch resolvedKind {
            case .stalled, .aborted, .failingLoop, .failingExit, .llmStopError: return true
            case .executingTool, .thinking, .compacting, .running, .waitingUser,
                 .verifiedPass, .sandboxBlocked, .unverifiedMutation, .llmSilentStop, .done:
                return false
            }
        }()
        let isCritical = (ownGuidance?.decision.isUrgent == true) || bannerCritical
        return (reason, isCritical, cleanNonEmpty(ownGuidance?.steeringPrompt))
    }

    @ViewBuilder
    private var fallbackFinishedAlertStrip: some View {
        if let content = Self.resolveFinishedAlertStripContent(
            wave: wave,
            alertBannerFallback: alertBannerFallback,
            guidanceFallback: guidanceFallback,
            repeatedFailureText: repeatedFailureText
        ) {
            let useExternalRework = Self.shouldShowSettledExternalTaskReworkTrigger(for: wave)
            CompactAlertStrip(
                reason: content.reason,
                isCritical: content.isCritical,
                steeringPrompt: useExternalRework ? nil : content.steeringPrompt,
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
                actionLabel: useExternalRework ? "写评论返工…" : nil,
                actionIcon: useExternalRework ? "arrow.uturn.forward" : "arrow.up.forward.app",
                actionHelp: useExternalRework ? "将返工说明填入底部评论框，确认后发表到 \(externalTaskProviderName) 任务并唤醒 AI 重跑" : nil,
                onAction: useExternalRework
                    ? { openFollowUpComment(prefill: content.steeringPrompt ?? content.reason) }
                    : nil
            )
        }
    }

    // MARK: - ⑤ 实时沉淀微条（v2：低打扰 1 行建议 + 记为门禁/规范 & 不用）

    static func shouldShowTestTamperingWarningStrip(
        isRunning: Bool,
        weakenedFindings: [SilentRiskFinding],
        hasSettledDeliveryReceipt: Bool
    ) -> Bool {
        guard !isRunning else { return false }
        let weakened = weakenedFindings.filter { $0.code == "test_assertion_weakened" }
        guard !weakened.isEmpty else { return false }
        let hasHigh = weakened.contains(where: \.isHigh)
        return hasHigh || !hasSettledDeliveryReceipt
    }

    private static func shortTestFileName(from rawPath: String) -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        let last = normalized.split(separator: "/").last.map(String.init) ?? ""
        return (last == "." || last == "..") ? "" : last
    }

    private static func asciiIdentifierCharCount(in text: String) -> Int {
        text.unicodeScalars.reduce(into: 0) { count, scalar in
            if scalar.isASCII && (
                (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || (scalar.value >= 0x30 && scalar.value <= 0x39)
                || scalar.value == 0x5F
            ) {
                count += 1
            }
        }
    }

    private static func cleanTestTamperingDetail(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        if trimmed.hasPrefix("删去原有测试用例"), trimmed.contains("「") {
            return "删减了原有测试用例"
        }

        var cleaned = trimmed
        if let openIdx = cleaned.firstIndex(of: "「") {
            let afterOpen = cleaned.index(after: openIdx)
            let quotedContent: Substring
            if let closeIdx = cleaned[afterOpen...].firstIndex(of: "」") {
                quotedContent = cleaned[afterOpen..<closeIdx]
            } else {
                quotedContent = cleaned[afterOpen...]
            }
            if asciiIdentifierCharCount(in: String(quotedContent)) > 24 {
                let prefix = cleaned[..<openIdx].trimmingCharacters(in: .whitespacesAndNewlines)
                if !prefix.isEmpty {
                    cleaned = prefix
                }
            }
        }

        if let colonIdx = cleaned.firstIndex(of: "：") {
            let prefix = cleaned[..<colonIdx].trimmingCharacters(in: .whitespacesAndNewlines)
            let suffix = cleaned[cleaned.index(after: colonIdx)...].trimmingCharacters(in: .whitespacesAndNewlines)
            if !prefix.isEmpty, asciiIdentifierCharCount(in: suffix) > 24 {
                cleaned = prefix
            }
        }

        return cleaned
    }

    static func testTamperingWarningSummary(for findings: [SilentRiskFinding]) -> String? {
        let weakened = findings.filter { $0.code == "test_assertion_weakened" }
        guard !weakened.isEmpty else { return nil }
        let hasHigh = weakened.contains(where: \.isHigh)
        guard let primary = (hasHigh ? weakened.first(where: \.isHigh) : nil) ?? weakened.first else {
            return nil
        }

        let shortName = shortTestFileName(from: primary.filePath)
        let rawDetail = primary.detail.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLabel = primary.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDetail = cleanTestTamperingDetail(!rawDetail.isEmpty ? rawDetail : rawLabel)

        guard !shortName.isEmpty || !cleanDetail.isEmpty else { return nil }

        if !hasHigh {
            if weakened.count > 1 {
                return shortName.isEmpty
                    ? "\(weakened.count) 处测试变动，可点「看 Diff」确认"
                    : "\(shortName) 等 \(weakened.count) 处测试变动，可点「看 Diff」确认"
            }
            let detailPhrase = cleanDetail.isEmpty ? "测试变动" : cleanDetail
            return shortName.isEmpty
                ? "\(detailPhrase)，可点「看 Diff」确认"
                : "\(shortName) \(detailPhrase)，可点「看 Diff」确认"
        }

        let core: String
        switch (shortName.isEmpty ? nil : shortName, cleanDetail.isEmpty ? nil : cleanDetail) {
        case let (.some(name), .some(detail)):
            core = "\(name) · \(detail)"
        case let (.some(name), .none):
            core = name
        case let (.none, .some(detail)):
            core = detail
        case (.none, .none):
            return nil
        }

        return weakened.count > 1 ? "\(core)（共 \(weakened.count) 处）" : core
    }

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

        let verifiedPass = wave.deliveryReceipt?.isVerifiedPass == true
        if let silentRisk = wave.silentRisk,
           silentRisk.hasBlockingSubstantiveRisk(verifiedPass: verifiedPass) || (!verifiedPass && silentRisk.hasFindings) {
            if let tamperingSummary = testTamperingWarningSummary(for: silentRisk.findings) {
                return tamperingSummary
            }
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
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkElevatedFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(PulsePalette.amber.opacity(0.20), lineWidth: 0.5)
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

    static func shouldShowStalePiBeaconHint(
        workspace: WorkspaceSummary?,
        isFocusCard: Bool,
        isDismissed: Bool
    ) -> Bool {
        guard isFocusCard, !isDismissed, let workspace else { return false }
        return workspace.hasStalePiBeacon
    }

    private var visibleStalePiBeaconWorkspace: WorkspaceSummary? {
        guard let workspace = owningWorkspace else { return nil }
        guard Self.shouldShowStalePiBeaconHint(
            workspace: workspace,
            isFocusCard: isFocusCard,
            isDismissed: store.isStalePiBeaconHintDismissed(workspaceId: workspace.id)
        ) else { return nil }
        return workspace
    }

    @ViewBuilder
    private var stalePiBeaconHintStrip: some View {
        if let workspace = visibleStalePiBeaconWorkspace {
            HStack(alignment: .center, spacing: 6) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)

                Text("该 Pi 窗口仍在运行旧版插件，终端输入 /reload 即可生效")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 4) {
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString("/reload", forType: .string)
                        store.showToast("已复制 /reload，回 Pi 终端粘贴回车即可")
                    } label: {
                        Text("复制 /reload")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.amber)
                            .padding(.horizontal, 7)
                            .frame(height: 20)
                            .background(
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .fill(PulsePalette.amber.opacity(0.14))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("复制 /reload 命令，切回该 Pi 终端粘贴回车即可热重载最新护栏")

                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                            store.dismissStalePiBeaconHint(workspaceId: workspace.id)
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
                    .help("本次会话暂不再提醒")
                    .accessibilityLabel("暂隐旧版 Pi 插件提醒")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.08))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(PulsePalette.amber.opacity(0.22), lineWidth: 0.5)
            )
            .transition(.opacity)
        }
    }

    @ViewBuilder
    private var immuneReadyHintStrip: some View {
        let readyCount = store.immuneReadyCount
        let hasHigherSeverityPanel = alertReason != nil
            || wave.deliveryReceipt?.isFailingExit == true
            || wave.deliveryReceipt?.isSandboxBlocked == true
            || wave.silentRisk?.hasHighRisk == true
            || !(wave.policyViolations ?? []).isEmpty
            || isShowingSettledHygieneCallout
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
                        rulesSubtab: .autoGuards,
                        scrollTargetId: "vigil-immune-graduation-section"
                    )
                } label: {
                    HStack(alignment: .center, spacing: 6) {
                        Text("有 \(readyCount) 条保护规则已观察达标，可开启自动拦截")
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Text("→ 查看")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.sky)
                            .fixedSize()
                    }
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
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkSubFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5)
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
            let bodyTitle = displayTitle.isEmpty ? "发现可复用规则" : displayTitle
            let stripTitle = "建议 · \(bodyTitle)"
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
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("建议")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(accentTint)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(accentTint.opacity(0.14))
                        )
                        .fixedSize()

                    Text(bodyTitle)
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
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
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PulsePalette.silkSubFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(
                        isL3 ? PulsePalette.amber.opacity(0.20) : Color.white.opacity(0.08),
                        lineWidth: 0.5
                    )
            )
            .transition(.opacity)
        }
    }
}

struct TactileActionButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect((configuration.isPressed && !reduceMotion) ? 0.96 : 1.0)
            .opacity(configuration.isPressed ? 0.82 : 1.0)
            .animation(reduceMotion ? nil : NotchMotion.press, value: configuration.isPressed)
    }
}

/// Scheme A 常态珊瑚红暂停胶囊（去除左侧冗余红点；常态克制红底，悬停态提亮微浮起）。
private struct SchemeAPausePillButton: View {
    let isDisabled: Bool
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        let isElevated = isHovered && !isDisabled
        Button(action: action) {
            Text("暂停")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(isElevated ? Color(agentPulseHex: 0xFFC2BE) : Color(agentPulseHex: 0xF58F89))
                .padding(.horizontal, 10)
                .frame(height: 24)
                .background(
                    Capsule()
                        .fill(isElevated ? PulsePalette.coral.opacity(0.24) : PulsePalette.matteTileHover)
                )
                .overlay(
                    Capsule()
                        .strokeBorder(
                            PulsePalette.coral.opacity(isElevated ? 0.45 : 0.16),
                            lineWidth: isElevated ? 0.75 : 0.5
                        )
                )
                .shadow(
                    color: isElevated ? PulsePalette.coral.opacity(0.20) : Color.clear,
                    radius: isElevated ? 4 : 0,
                    x: 0,
                    y: isElevated ? 2 : 0
                )
                .scaleEffect(isElevated && !reduceMotion ? 1.03 : 1.0)
                .offset(y: isElevated && !reduceMotion ? -1.0 : 0)
                .contentShape(Capsule())
                .fixedSize()
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.45 : 1.0)
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(NotchMotion.hover) {
                    isHovered = hovering
                }
            }
        }
        .help(helpText)
    }
}

/// 状态行固定尺寸无位移 `↗` 跳转按钮：平时透明无框，悬停平滑显出柔和圆形底纹（零宽度跳动）。
private struct JumpToHostInlineButton: View {
    var helpText: String = "点击切换到对应的 Agent 宿主窗口面板"
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.up.right")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(
                    isHovered ? PulsePalette.primaryText : PulsePalette.metaText
                )
                .frame(width: 26, height: 26)
                .background(
                    Circle()
                        .fill(isHovered ? Color.white.opacity(0.075) : Color.clear)
                )
                .contentShape(Circle())
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .padding(.trailing, -5)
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
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(highlighted ? PulsePalette.silkSubFillHover : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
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

/// 已结束无头外部任务波次的中性圆角幽灵按钮：仅评论框展开时微带柔和琥珀激活态。
private struct SettledExternalTaskReworkInlineButton: View {
    let isActive: Bool
    let isBusy: Bool
    let providerDisplayName: String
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
                Text("写评论返工…")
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
        .help("展开评论框，发送后将公开发表到 \(providerDisplayName) 任务并唤醒 AI 重跑")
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

/// 统一无边框光学眼眸按钮：左键点击直接切回原窗口（或外部任务页）；悬停时以原色开心笑眼温暖呼应，无遮挡胶囊。
struct InteractiveMascotFocusButton: View {
    let agentType: String
    let isProcessing: Bool
    var isVisible: Bool = true
    var emotion: OpticalEyeEmotion? = nil
    let metrics: WaveCard.HeaderMascotLayoutMetrics
    let isExternalTask: Bool
    let onFocusHost: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible
    @State private var isHovered = false

    private var helpText: String {
        isExternalTask
            ? "点击打开外部任务页"
            : "点击切回原窗口"
    }

    private var effectiveEmotion: OpticalEyeEmotion? {
        isHovered ? .happy : emotion
    }

    var body: some View {
        Button {
            onFocusHost()
        } label: {
            Color.clear
                .frame(width: metrics.layoutWidth, height: metrics.layoutHeight)
                .overlay(alignment: .center) {
                    AgentLogoView(
                        agentType: agentType,
                        isProcessing: isProcessing,
                        size: metrics.visualSize,
                        isVisible: isVisible && drawerVisible,
                        emotion: effectiveEmotion
                    )
                    .scaleEffect(isHovered && !reduceMotion ? 1.05 : 1.0)
                    .offset(
                        x: metrics.opticalOffsetX,
                        y: metrics.opticalOffsetY + (isHovered && !reduceMotion ? -1.5 : 0)
                    )
                    .animation(
                        reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.72),
                        value: isHovered
                    )
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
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
    }
}

/// 评论与纠偏区单个附件条目：图片渲染为 30×30 圆角缩略图，非图片渲染为紧凑文件胶囊。
private struct CommentAttachmentThumbnailItem: View {
    let attachment: CommentImageAttachment
    let onRemove: () -> Void

    @State private var thumbnail: NSImage?

    private static func fileSymbolName(for fileName: String) -> String {
        let ext = (fileName as NSString).pathExtension.lowercased()
        switch ext {
        case "pdf":
            return "doc.richtext"
        case "csv", "xls", "xlsx":
            return "tablecells"
        case "zip", "tar", "gz", "tgz", "bz2", "xz", "7z":
            return "doc.zipper"
        case "txt", "md", "markdown", "json", "yaml", "yml", "log", "xml", "toml", "ini",
             "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt",
             "c", "h", "cpp", "hpp", "sh", "zsh", "sql", "html", "css", "scss", "diff", "patch":
            return "doc.text"
        default:
            return "doc"
        }
    }

    var body: some View {
        if attachment.isImage {
            ZStack(alignment: .topTrailing) {
                Group {
                    if let thumbnail {
                        Image(nsImage: thumbnail)
                            .resizable()
                            .aspectRatio(contentMode: .fill)
                    } else {
                        ZStack {
                            Color.white.opacity(0.06)
                            Image(systemName: "photo")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(PulsePalette.metaText)
                        }
                    }
                }
                .frame(width: 30, height: 30)
                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(PulsePalette.hairline, lineWidth: 0.5)
                )

                Button(action: onRemove) {
                    Image(systemName: "xmark")
                        .font(.system(size: 7, weight: .bold))
                        .foregroundStyle(Color.white.opacity(0.92))
                        .frame(width: 12, height: 12)
                        .background(
                            Circle()
                                .fill(Color.black.opacity(0.78))
                        )
                        .overlay(
                            Circle()
                                .strokeBorder(Color.white.opacity(0.24), lineWidth: 0.5)
                        )
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .offset(x: 2, y: -2)
                .help("移除图片 \(attachment.fileName)")
                .accessibilityLabel("移除图片 \(attachment.fileName)")
            }
            .frame(width: 32, height: 30)
            .onAppear {
                if thumbnail == nil {
                    thumbnail = CommentImageAttachmentStore.loadThumbnail(at: attachment.filePath)
                }
            }
            .onChange(of: attachment.filePath) { _, nextPath in
                thumbnail = CommentImageAttachmentStore.loadThumbnail(at: nextPath)
            }
        } else {
            HStack(spacing: 5) {
                Image(systemName: Self.fileSymbolName(for: attachment.fileName))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)

                Text(attachment.fileName)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Button(action: onRemove) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(PulsePalette.metaText)
                        .frame(width: 14, height: 14)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .accessibilityLabel("移除附件 \(attachment.fileName)")
            }
            .padding(.horizontal, 8)
            .frame(height: 30)
            .frame(maxWidth: 156)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(0.06))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(PulsePalette.hairline, lineWidth: 0.5)
            )
            .help("\(attachment.filePath)（点击 × 移除）")
        }
    }
}

/// 拓扑下钻 Push/Pop 水平微滑 + 透明度转场修饰器（无模糊、无离屏合成）。
private struct HorizontalSlideOpacityModifier: ViewModifier {
    let xOffset: CGFloat
    let opacity: Double

    func body(content: Content) -> some View {
        content
            .offset(x: xOffset)
            .opacity(opacity)
    }
}
