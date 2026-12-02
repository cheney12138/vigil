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

private enum WaveStatusKind {
    case executingTool
    case thinking
    case compacting
    case running
    case stalled
    case waitingUser
    case aborted
    case failingLoop
    case verifiedPass
    case unverifiedMutation
    case failingExit
    case llmStopError
    case llmSilentStop
    case done

    var isActiveRunning: Bool {
        switch self {
        case .executingTool, .thinking, .compacting, .running: return true
        case .stalled, .waitingUser, .aborted, .failingLoop,
             .verifiedPass, .unverifiedMutation, .failingExit,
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

    /// 已结束卡片默认只展示最后 3 条节点，点开看全部。
    @State private var timelineExpanded = false
    /// 代码改动折叠态：nil = 跟随默认规则（焦点卡展开 / 历史卡收起）。
    @State private var codeChangesOverride: Bool?
    /// 焦点卡点了「展开其余 M 个文件」之后：展示到 8 个上限。
    @State private var codeChangesShowAll = false
    /// nil = 跟随默认规则（进行中展开 / 已结束收起）。
    @State private var subtasksExpandedOverride: Bool?
    /// 长进度广播全文展开态（> 70 字时点击切换）。
    @State private var isProgressExpanded = false
    /// 结构化任务清单默认折叠（标题行已展示当前进行中步骤）。
    @State private var planStepsExpanded = false

    /// 只保留真正的项目源码文件扩展名（把 /tmp 截图、临时日志这类噪音挡在卡片外）。
    private static let sourceExtensions: Set<String> = [
        "swift", "m", "mm", "h", "ts", "tsx", "js", "jsx", "json", "md",
        "py", "go", "rs", "java", "kt", "kts", "c", "cc", "cpp", "hpp",
        "css", "scss", "html", "sh", "sql", "yml", "yaml", "toml",
    ]

    // MARK: - 派生：状态

    /// 头部状态标签：明确区分「执行工具」vs「LLM 思考中」vs「压缩上下文」vs 结束态四级交付结论。
    private var statusKind: WaveStatusKind {
        let states = wave.isRunning ? wave.activeWorkerStates : wave.workers.map(\.liveState)
        if wave.isRunning {
            if states.contains(.stalled) { return .stalled }
            if states.contains(.aborted) { return .aborted }
            if states.contains(.waitingUser) { return .waitingUser }
            if states.contains(.executingTool) { return .executingTool }
            if states.contains(.compacting) { return .compacting }
            if states.contains(.thinking) { return .thinking }
            return .running
        }
        if wave.deliveryReceipt?.isFailingExit == true { return .failingExit }
        if let attr = wave.stopAttribution, attr.isLlmFault {
            return attr.isRed ? .llmStopError : .llmSilentStop
        }
        if wave.deliveryReceipt?.isUnverifiedMutation == true { return .unverifiedMutation }
        if wave.deliveryReceipt?.isVerifiedPass == true { return .verifiedPass }
        if wave.stopAttribution?.kind == "user_aborted" { return .aborted }
        if wave.deliveryReceipt != nil { return .done }
        if states.contains(.stalled) { return .stalled }
        if states.contains(.aborted) { return .aborted }
        if wave.evidenceLevel == .failingLoop || wave.verifyFailCount > 0 { return .failingLoop }
        return .done
    }

    private var statusLabel: String {
        switch statusKind {
        case .executingTool: return "执行工具"
        case .thinking: return "LLM 思考中"
        case .compacting: return "压缩上下文"
        case .running: return "进行中"
        case .stalled: return "卡住"
        case .waitingUser: return "等待你确认"
        case .aborted: return "已中断"
        case .failingLoop: return "报错循环"
        case .verifiedPass: return "已实测通过"
        case .unverifiedMutation: return "未验证交付"
        case .failingExit: return "带伤停机"
        case .llmStopError:
            let label = wave.stopAttribution?.label.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return label.isEmpty ? "LLM 接口报错" : label
        case .llmSilentStop:
            let label = wave.stopAttribution?.label.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return label.isEmpty ? "LLM 空回早停" : label
        case .done: return "已完成"
        }
    }

    private var statusIcon: String {
        switch statusKind {
        case .executingTool: return "wrench.and.screwdriver.fill"
        case .thinking: return "sparkles"
        case .compacting: return "arrow.triangle.2.circlepath"
        case .running: return "circle.fill"
        case .stalled: return "exclamationmark.triangle.fill"
        case .waitingUser: return "hand.raised.fill"
        case .aborted: return "xmark.circle.fill"
        case .failingLoop: return "arrow.triangle.2.circlepath"
        case .verifiedPass: return "checkmark.seal.fill"
        case .unverifiedMutation: return "exclamationmark.triangle.fill"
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
        case .stalled, .waitingUser, .unverifiedMutation, .llmSilentStop: return PulsePalette.amber
        case .aborted, .failingLoop, .failingExit, .llmStopError: return PulsePalette.coral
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

    private var alertBannerText: String? {
        if let own = readableWaveText(wave.activeAlertBanner ?? "") { return own }
        return readableWaveText(alertBannerFallback ?? "")
    }

    private var alertBannerIsCritical: Bool {
        switch statusKind {
        case .stalled, .aborted, .failingLoop, .failingExit, .llmStopError: return true
        case .executingTool, .thinking, .compacting, .running, .waitingUser,
             .verifiedPass, .unverifiedMutation, .llmSilentStop, .done:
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
             .verifiedPass, .unverifiedMutation, .failingExit,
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
        (wave.timeline ?? []).filter { step in
            !singleLinePrompt(step.label).isEmpty || !(step.detail ?? "").isEmpty
        }
    }

    /// daemon 没给 running 节点、但给了 currentStepLabel 时，合成一个实时跳动的当前步骤。
    private var liveTimelineRow: TurnTimelineStep? {
        guard wave.isRunning else { return nil }
        guard !timelineSteps.contains(where: \.isRunning) else { return nil }
        guard let label = readableWaveText(wave.currentStepLabel ?? "") else { return nil }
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
        if statusKind == .thinking,
           let last = steps.last,
           last.isRunning,
           Self.isGenericThinkingLabel(last.label) {
            let stepStart = last.ts > 0 ? last.ts : liveStepStartedAt
            if wave.startedAt <= 0 || stepStart - wave.startedAt < 10_000 {
                steps.removeLast()
            }
        }
        return steps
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

    private var sourceChanges: [FileChangeSummary] {
        (wave.codeChanges ?? []).filter { change in
            let lowered = change.path.lowercased()
            guard !lowered.isEmpty else { return false }
            if lowered.contains("/tmp/") || lowered.hasPrefix("/tmp") { return false }
            let ext = lowered.split(separator: ".").last.map(String.init) ?? ""
            return Self.sourceExtensions.contains(ext)
        }
    }

    /// 代码改动是否展开：运行中默认收起，结束后焦点卡默认展开，历史卡默认收起。
    private var isCodeChangesExpanded: Bool { codeChangesOverride ?? (isFocusCard && !wave.isRunning) }

    private var isSubtasksExpanded: Bool {
        if let override = subtasksExpandedOverride { return override }
        return wave.isRunning
    }

    // MARK: - Body

    var body: some View {
        let changes = sourceChanges
        let steps = allTimelineSteps
        let showNarrateButton = !wave.isRunning
            && !wave.hasRealAiNarrative
            && (!changes.isEmpty || steps.count >= 2)

        let hasEvidenceSection = !steps.isEmpty
            || !changes.isEmpty
            || (wave.mode == .parallelWave && !(wave.isOrchestrated ? wave.childWorkers : wave.workers).isEmpty)
            || !(wave.subagents ?? []).isEmpty

        VStack(alignment: .leading, spacing: 10) {
            // Zone 1: 顶部状态行 + 任务焦点标题（清晰主次，无浮夸胶囊框）
            VStack(alignment: .leading, spacing: 6) {
                headerRow(showNarrateButton: showNarrateButton)

                if let promptText {
                    Text(promptText)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineSpacing(2)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

            // Zone 2: 唯一重点结论 / 异常行动带（主操作焦点）
            deliveryReceiptStrip
            stopAttributionStrip
            unifiedRunningAlertPanel
            nativeWaitingUserStrip
            historicalTrapStrip
            finishedPolicyViolationsStrip
            progressNoteBlock
            WavePlanStepsSection(
                steps: wave.planSteps ?? [],
                isExpanded: $planStepsExpanded
            )
            fallbackFinishedAlertStrip

            // Zone 3: 支撑证据（时间线 + 代码改动 + 子任务，平铺在卡片画布上，绝不套娃）
            if hasEvidenceSection {
                VStack(alignment: .leading, spacing: 8) {
                    Hairline()
                    WaveTimelineSection(
                        allSteps: steps,
                        isWaveRunning: wave.isRunning,
                        waveStartedAtMs: wave.startedAt,
                        liveStepStartedAtMs: liveStepStartedAt,
                        sourceChanges: changes,
                        isExpanded: $timelineExpanded
                    )
                    WaveCodeChangesSection(
                        sourceChanges: changes,
                        isFocusCard: isFocusCard,
                        isWaveRunning: wave.isRunning,
                        overrideExpanded: $codeChangesOverride,
                        showAll: $codeChangesShowAll
                    )
                    WaveSubtasksSection(
                        wave: wave,
                        conflictingSessionIds: conflictingSessionIds,
                        overrideExpanded: $subtasksExpandedOverride
                    )
                }
            }

            WaveConclusionSection(
                wave: wave,
                promptText: promptText,
                activeDeliveryReceipt: activeDeliveryReceipt
            )
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(wave.isRunning ? Color.white.opacity(0.055) : PulsePalette.cardFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .stroke(cardStrokeColor, lineWidth: 1)
        )
        .animation(.spring(response: 0.3, dampingFraction: 0.86), value: timelineExpanded)
        .animation(.spring(response: 0.3, dampingFraction: 0.86), value: isCodeChangesExpanded)
        .animation(.spring(response: 0.3, dampingFraction: 0.86), value: codeChangesShowAll)
        .animation(.spring(response: 0.3, dampingFraction: 0.86), value: isSubtasksExpanded)
        .animation(.spring(response: 0.3, dampingFraction: 0.86), value: planStepsExpanded)
        .animation(.spring(response: 0.28, dampingFraction: 0.88), value: isProgressExpanded)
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

    @ViewBuilder
    private var deliveryReceiptStrip: some View {
        if activeDeliveryReceipt != nil || trimmedHandoffSummary != nil {
            let isCleanPass = activeDeliveryReceipt?.isVerifiedPass == true
                && activeDeliveryReceipt?.hasUncoveredStacks != true
            DeliveryReceiptStrip(
                receipt: activeDeliveryReceipt,
                handoffSummary: isCleanPass ? nil : trimmedHandoffSummary,
                onCopyFollowUp: { prompt in
                    store.copyToClipboard(prompt, toast: "追问指令已复制 ✓")
                },
                onCopyHandoff: { handoff in
                    store.copyToClipboard(handoff, toast: "交付摘要已复制 ✓")
                }
            )
        }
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
                CompactAlertStrip(
                    reason: reason,
                    isCritical: attr.isRed,
                    steeringPrompt: prompt,
                    onCopy: { prompt in
                        store.copyToClipboard(prompt, toast: "续跑指令已复制 ✓")
                    }
                )
            }
        }
    }

    @ViewBuilder
    private var unifiedRunningAlertPanel: some View {
        let items = unifiedRunningAlertEntries
        if !items.isEmpty {
            UnifiedAlertPanel(
                entries: items,
                onCopyPrompt: { prompt in
                    let toast = items.count > 1 ? "已复制全部 \(items.count) 条纠偏指令 ✓" : "纠偏指令已复制 ✓"
                    store.copyToClipboard(prompt, toast: toast)
                }
            )
        }
    }

    @ViewBuilder
    private var nativeWaitingUserStrip: some View {
        if wave.isRunning,
           statusKind == .waitingUser,
           store.pendingInteractions.isEmpty,
           unifiedRunningAlertEntries.isEmpty {
            CompactAlertStrip(
                reason: "等待你在宿主窗口确认工具或命令授权，确认后将自动继续",
                isCritical: false,
                steeringPrompt: nil,
                onCopy: { _ in }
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
                    store.copyToClipboard(prompt, toast: "历史解法已复制 ✓")
                }
            )
        }
    }

    private var unifiedRunningAlertEntries: [UnifiedAlertEntry] {
        guard wave.isRunning || wave.activeGuardrail?.code == "stalled" else { return [] }
        var items: [UnifiedAlertEntry] = []

        // 1. 并发文件撞车（仅当未在工作区顶部单独展示 FileConflictBanner 时并入）
        let activeConflicts: [FileConflictDetail] = {
            if let own = wave.fileConflicts, !own.isEmpty { return own }
            return workspaceFileConflicts ?? []
        }()
        if !suppressFileConflictGuardrail, !activeConflicts.isEmpty {
            let fileNames = Array(activeConflicts.prefix(3).map(\.fileName))
            let location = fileNames.joined(separator: ", ")
            let sessionCount = Set(activeConflicts.flatMap(\.sessionIds)).count
            let reason = sessionCount >= 2
                ? "\(sessionCount) 个并行任务正在同时修改同一文件，存在互相覆盖风险"
                : "多个任务正在同时修改同一文件，存在互相覆盖风险"
            let fallbackPrompt = "检测到并发文件冲突（\(location)），请先暂停继续写入冲突文件，核对 git diff 后再继续。"
            let prompt = workspaceConflictPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
            items.append(
                UnifiedAlertEntry(
                    id: "conflict:\(location)",
                    kind: .conflict,
                    isRed: true,
                    badge: "并发撞车",
                    location: location,
                    reason: reason,
                    prompt: (prompt?.isEmpty == false ? prompt! : fallbackPrompt)
                )
            )
        }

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
        if let guardrail = wave.activeGuardrail {
            let coveredByPolicy = guardrail.code == "policy_violation" && !violations.isEmpty
            let coveredByConflict = guardrail.isFileConflict && (!activeConflicts.isEmpty || suppressFileConflictGuardrail)
            if !coveredByPolicy && !coveredByConflict {
                let reason = readableWaveText(guardrail.reason)
                    ?? guardrail.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                if !reason.isEmpty {
                    let isStalled = guardrail.code == "stalled"
                    let isCommandStall = isStalled
                        && (reason.contains("已跑 ") || reason.contains("调用命令") || reason.contains("运行 "))
                    items.append(
                        UnifiedAlertEntry(
                            id: "guardrail:\(guardrail.code)",
                            kind: .guardrail,
                            isRed: guardrail.isRed,
                            badge: isCommandStall ? "命令卡住" : (isStalled ? "响应停滞" : (guardrail.isRed ? "运行告警" : "提示")),
                            location: isCommandStall ? "先在终端按 Esc 中断，再粘纠偏" : nil,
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
                    }
                )
            }
        }
    }

    // MARK: - ① 头部：Logo + 状态标签 + 唯一一个解读按钮

    private func headerRow(showNarrateButton: Bool) -> some View {
        HStack(spacing: 7) {
            // 卡片头部保持静止，用利落的排版层级（无臃肿状态胶囊）呈现状态与耗时。
            AgentLogoView(agentType: headerAgentType, isProcessing: false, size: 13)

            statusChip

            Spacer(minLength: 6)

            if showNarrateButton {
                narrateButton
            }
        }
    }

    private var statusChip: some View {
        let tint = statusTint
        let totalStartedAt = wave.startedAt > 0 ? wave.startedAt : liveStepStartedAt

        return HStack(spacing: 5) {
            Image(systemName: statusIcon)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(tint)

            Text(statusLabel)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(tint)
                .lineLimit(1)
                .fixedSize()

            if statusKind.isActiveRunning, totalStartedAt > 0 {
                Text("·")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(PulsePalette.tertiaryText)
                LiveElapsedText(
                    startedAtMs: totalStartedAt,
                    prefix: "",
                    stuckThresholdSeconds: .infinity
                )
            } else if let duration = wave.durationSeconds {
                Text("·")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(PulsePalette.tertiaryText)
                Text(compactDurationText(duration))
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize()
            }
        }
        .fixedSize()
    }

    /// 全卡唯一一个 AI 入口：明确做成可交互的次级操作按钮（图标 + 悬停高光 + 手型光标 + 按压与解读中反馈），
    /// 一眼可识别为可点击触发器，而非静态徽章，同时不与主告警操作抢重心。
    private var narrateButton: some View {
        NarrateActionButton(
            isInterpreted: wave.hasRealAiNarrative,
            narrativeFingerprint: "\(wave.hasRealAiNarrative)|\(wave.summary.count)|\(wave.decisionNote?.count ?? 0)"
        ) {
            if wave.workers.isEmpty {
                store.requestDiagnose(sessionId: wave.primarySessionId, turnId: wave.primaryTurnId)
            } else {
                for worker in wave.workers {
                    store.requestDiagnose(sessionId: worker.sessionId, turnId: worker.turnId)
                }
            }
        }
    }

    // MARK: - ②.5 运行中进度广播（v1.0）

    @ViewBuilder
    private var progressNoteBlock: some View {
        if wave.isRunning,
           let rawNote = wave.liveProgressNote?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawNote.isEmpty {
            let canExpand = rawNote.count > 70
            let content = HStack(alignment: .top, spacing: 6) {
                Image(systemName: "text.bubble.fill")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(PulsePalette.sky.opacity(0.85))
                    .padding(.top, 2)

                Text(rawNote)
                    .font(.system(size: 10.5))
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(isProgressExpanded ? nil : 2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 7.5, style: .continuous)
                    .fill(Color.white.opacity(0.035))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7.5, style: .continuous)
                    .stroke(PulsePalette.hairline, lineWidth: 1)
            )

            if canExpand {
                Button {
                    isProgressExpanded.toggle()
                } label: {
                    content
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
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
            CompactAlertStrip(
                reason: reason,
                isCritical: alertIsCritical,
                steeringPrompt: steeringPromptText,
                onCopy: { prompt in
                    store.copyToClipboard(prompt, toast: "纠偏指令已复制 ✓")
                }
            )
        }
    }
}

private struct TactileActionButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1.0)
            .opacity(configuration.isPressed ? 0.82 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 卡片右上角「AI 解读 / 重新解读」触发按钮：带图标、顶边微光按键质感、悬停态、手型光标与点击即时反馈。
private struct NarrateActionButton: View {
    let isInterpreted: Bool
    let narrativeFingerprint: String
    let action: () -> Void

    @State private var isHovered = false
    @State private var isRequesting = false
    @State private var resetTask: Task<Void, Never>?

    private var accentColor: Color {
        isInterpreted ? Color.white.opacity(0.75) : PulsePalette.violet
    }

    var body: some View {
        Button {
            guard !isRequesting else { return }
            isRequesting = true
            action()
            resetTask?.cancel()
            resetTask = Task {
                try? await Task.sleep(for: .seconds(6))
                if !Task.isCancelled {
                    isRequesting = false
                }
            }
        } label: {
            HStack(spacing: 4) {
                if isRequesting {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.55)
                        .frame(width: 9, height: 9)
                } else {
                    Image(systemName: isInterpreted ? "arrow.clockwise" : "sparkles")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(isHovered ? Color.white : accentColor)
                }

                Text(isRequesting ? "解读中…" : (isInterpreted ? "重新解读" : "AI 解读"))
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(
                        isRequesting
                            ? PulsePalette.secondaryText
                            : (isHovered ? Color.white : Color.white.opacity(0.86))
                    )
                    .lineLimit(1)
            }
            .padding(.horizontal, 8.5)
            .padding(.vertical, 3.5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(
                        isHovered
                            ? (isInterpreted ? Color.white.opacity(0.15) : PulsePalette.violet.opacity(0.22))
                            : (isInterpreted ? Color.white.opacity(0.085) : PulsePalette.violet.opacity(0.12))
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(
                        LinearGradient(
                            colors: [
                                isHovered
                                    ? (isInterpreted ? Color.white.opacity(0.36) : PulsePalette.violet.opacity(0.65))
                                    : (isInterpreted ? Color.white.opacity(0.22) : PulsePalette.violet.opacity(0.38)),
                                isHovered
                                    ? Color.white.opacity(0.16)
                                    : Color.white.opacity(0.08),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: 1
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(TactileActionButtonStyle())
        .disabled(isRequesting)
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.14)) {
                isHovered = hovering
            }
            if hovering {
                NSCursor.pointingHand.set()
            } else {
                NSCursor.arrow.set()
            }
        }
        .onDisappear {
            resetTask?.cancel()
            if isHovered {
                isHovered = false
                NSCursor.arrow.set()
            }
        }
        .onChange(of: narrativeFingerprint) { _, _ in
            if isRequesting {
                resetTask?.cancel()
                isRequesting = false
            }
        }
        .help(isInterpreted
              ? "点击重新用 DeepSeek 生成这一轮的大白话解读"
              : "点击按需调用 DeepSeek 把这一轮翻译成人话（卡片本身 0 Token）")
    }
}
