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
    /// 仅首位焦点卡允许承载 Step 1 / Step 2 气泡引导，防止多波次并行时重复弹出。
    var allowsOnboardingBubble: Bool = false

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
    /// 当前波次正在请求 DeepSeek AI 解读。
    @State private var isDiagnosingThisWave = false
    @State private var diagnosisResetTask: Task<Void, Never>?
    /// 当前选中展开内联 Git Diff 的文件路径。
    @State private var selectedDiffPath: String?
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
        case .unverifiedMutation: return "未跑编译/测试"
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
        case .unverifiedMutation, .llmSilentStop: return PulsePalette.warn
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
            case "新评论": prefix = "评论"
            case "新指派": prefix = "指派"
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
        let canDiagnose = !wave.isRunning
            && (wave.hasRealAiNarrative || !changes.isEmpty || steps.count >= 2)
        let narrativeFingerprint = "\(wave.hasRealAiNarrative)|\(wave.summary.count)|\(wave.decisionNote?.count ?? 0)"

        let hasEvidenceSection = !steps.isEmpty
            || !changes.isEmpty
            || (wave.mode == .parallelWave && !(wave.isOrchestrated ? wave.childWorkers : wave.workers).isEmpty)
            || !(wave.subagents ?? []).isEmpty

        let headlineText = primaryHeadlineText
        let triggerLine = wave.multicaIssue.flatMap { issue in
            multicaIssueTitle.flatMap { multicaTriggerLine(issue: issue, issueTitle: $0) }
        }

        VStack(alignment: .leading, spacing: 10) {
            // Zone 1: 顶部状态行（含右侧生命体征示波器）+ 任务焦点标题（统一左侧 3D 手办布局）
            headerZone(
                headlineText: headlineText,
                triggerLine: triggerLine,
                canDiagnose: canDiagnose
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
                        withAnimation(.spring(response: 0.25, dampingFraction: 0.88)) {
                            store.dismissOnboardingGuide()
                        }
                    },
                    onNext: {
                        withAnimation(.spring(response: 0.25, dampingFraction: 0.88)) {
                            store.advanceOnboardingStep()
                        }
                    }
                )
                .transition(.opacity)
            }

            // Zone 2: 唯一重点结论 / 异常行动带（主操作焦点）
            deliveryReceiptStrip
            stopAttributionStrip
            unifiedRunningAlertPanel
            budgetAlertStrip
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
                        isDrawerVisible: store.visualExpanded,
                        isExpanded: $timelineExpanded
                    )
                    WaveCodeChangesSection(
                        sourceChanges: changes,
                        isFocusCard: isFocusCard,
                        isWaveRunning: wave.isRunning,
                        overrideExpanded: $codeChangesOverride,
                        showAll: $codeChangesShowAll,
                        workspaceCwd: owningWorkspace?.cwd ?? "",
                        selectedDiffPath: $selectedDiffPath,
                        preferredAgentType: headerAgentType,
                        onFileOpened: { fileName, appName in
                            store.showToast("已在 \(appName) 打开 \(fileName)")
                        }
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
                promptText: headlineText,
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
        }
        .onDisappear {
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

    @ViewBuilder
    private var deliveryReceiptStrip: some View {
        if !wave.isRunning && (activeDeliveryReceipt != nil || trimmedHandoffSummary != nil) {
            let changes = sourceChanges
            let totalAdded = changes.reduce(0) { $0 + max(0, $1.addedLines) }
            let totalRemoved = changes.reduce(0) { $0 + max(0, $1.removedLines) }
            let lineDelta: (added: Int, removed: Int)? = (totalAdded > 0 || totalRemoved > 0)
                ? (totalAdded, totalRemoved)
                : nil

            let isCleanPass = activeDeliveryReceipt?.isVerifiedPass == true
                && activeDeliveryReceipt?.hasUncoveredStacks != true
            let hasMutationsOrNeedsHandoff = !changes.isEmpty
                || (activeDeliveryReceipt?.mutatedSourceFiles ?? 0) > 0
                || activeDeliveryReceipt?.isUnverifiedMutation == true
                || activeDeliveryReceipt?.isFailingExit == true
                || activeDeliveryReceipt?.hasUncoveredStacks == true
                || trimmedHandoffSummary != nil
            let handoffBundle: String? = hasMutationsOrNeedsHandoff
                ? CrossAgentHandoffBuilder.build(wave: wave, workspace: owningWorkspace)
                : trimmedHandoffSummary

            let toggleDiffAction: (() -> Void)? = changes.isEmpty ? nil : {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                    if selectedDiffPath != nil {
                        selectedDiffPath = nil
                    } else {
                        codeChangesOverride = true
                        selectedDiffPath = changes.first?.path
                    }
                }
            }

            let acknowledgeAction: (() -> Void)? = (isFocusCard && isCleanPass)
                ? { store.acknowledgeCompletedWave() }
                : nil

            DeliveryReceiptStrip(
                receipt: activeDeliveryReceipt,
                handoffSummary: handoffBundle,
                lineDelta: lineDelta,
                isDiffActive: selectedDiffPath != nil,
                onToggleDiff: toggleDiffAction,
                onCopyFollowUp: { prompt in
                    store.copyToClipboard(prompt, toast: "追问指令已复制 ✓")
                },
                onCopyHandoff: { handoff in
                    store.copyToClipboard(handoff, toast: "交接包已复制 ✓")
                },
                onAcknowledge: acknowledgeAction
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
                let showRetryAction = attr.retryable == true && isAntigravityWave
                CompactAlertStrip(
                    reason: reason,
                    isCritical: attr.isRed,
                    steeringPrompt: prompt,
                    onCopy: { prompt in
                        store.copyToClipboard(prompt, toast: "续跑指令已复制 ✓")
                    },
                    actionLabel: showRetryAction ? "去窗口重试" : nil,
                    onAction: showRetryAction
                        ? { store.activateWavePanel(wave, workspace: store.selectedWorkspace ?? owningWorkspace) }
                        : nil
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
    private var budgetAlertStrip: some View {
        if wave.isRunning,
           let alert = wave.liveTelemetry?.budgetAlert {
            let reason = alert.reason.trimmingCharacters(in: .whitespacesAndNewlines)
            let suggestion = alert.suggestion.trimmingCharacters(in: .whitespacesAndNewlines)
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
                                .font(.system(size: 9.5, weight: .medium))
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .layoutPriority(1)
                        }

                        if !suggestion.isEmpty {
                            Text(reason.isEmpty ? suggestion : "· \(suggestion)")
                                .font(.system(size: 9.5, weight: .regular))
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    .help(suggestion.isEmpty ? reason : "\(reason)\n\(suggestion)")

                    Spacer(minLength: 4)

                    Button {
                        let handoff = CrossAgentHandoffBuilder.buildStopLossHandoff(
                            wave: wave,
                            workspaceName: owningWorkspace?.projectName,
                            workspaceCwd: owningWorkspace?.cwd
                        )
                        store.copyToClipboard(handoff, toast: "止损交接包已复制 ✓（可直接贴入新会话）")
                    } label: {
                        HStack(alignment: .center, spacing: 3) {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 7.5, weight: .bold))
                            Text("止损交接")
                                .font(.system(size: 8.5, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(tint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(tint.opacity(alert.isRed ? 0.16 : 0.12))
                        )
                        .contentShape(Capsule(style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("复制止损交接包，直接贴入新会话继续收尾")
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
           unifiedRunningAlertEntries.isEmpty {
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

            CompactAlertStrip(
                reason: reason,
                isCritical: false,
                steeringPrompt: nil,
                onCopy: { _ in },
                actionLabel: "打开面板",
                actionIcon: "arrow.up.forward",
                onAction: {
                    store.activateSessionPanel(
                        sessionIds: candidateIds,
                        projectName: workspace?.projectName ?? "",
                        cwd: workspace?.cwd ?? "",
                        agentType: waitingAgentType
                    )
                }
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
        // 若当前工作区顶部正展示交互确认卡，则跳过 stalled / 命令卡住告警避免视觉打架。
        if let guardrail = wave.activeGuardrail {
            let coveredByPolicy = guardrail.code == "policy_violation" && !violations.isEmpty
            let coveredByConflict = guardrail.isFileConflict && (!activeConflicts.isEmpty || suppressFileConflictGuardrail)
            let isStalled = guardrail.code == "stalled"
            let suppressedByPendingInteraction = isStalled && hasPendingInteractionForCurrentWorkspace
            if !coveredByPolicy && !coveredByConflict && !suppressedByPendingInteraction {
                let reason = readableWaveText(guardrail.reason)
                    ?? guardrail.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                if !reason.isEmpty {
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

    private var shouldShowInlinePulseMonitor: Bool {
        wave.isRunning || isWaitingUserForWave || wave.health == .alert
    }

    private func headerZone(
        headlineText: String?,
        triggerLine: String?,
        canDiagnose: Bool
    ) -> some View {
        HStack(alignment: .center, spacing: 12) {
            mascotNarrateButton(size: 50, canDiagnose: canDiagnose)

            VStack(alignment: .leading, spacing: 4) {
                statusRow

                headlineBlock(headlineText: headlineText, triggerLine: triggerLine)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var statusRow: some View {
        HStack(alignment: .center, spacing: 5) {
            statusChip
                .layoutPriority(1)

            liveTelemetryLabel

            if isDiagnosingThisWave {
                Text("✨ 解读中…")
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(PulsePalette.sky.opacity(0.88))
                    .lineLimit(1)
                    .fixedSize()
                    .transition(.opacity)
            }

            jumpToHostInlineButton

            if let issue = wave.multicaIssue {
                multicaHeaderBadges(issue)
            }

            Spacer(minLength: 10)

            if shouldShowInlinePulseMonitor {
                WaveInlinePulseMonitorView(
                    wave: wave,
                    hasPendingInteraction: isWaitingUserForWave,
                    isAlert: isAlertForWave,
                    isPaused: !store.visualExpanded
                )
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: isDiagnosingThisWave)
    }

    @ViewBuilder
    private func headlineBlock(headlineText: String?, triggerLine: String?) -> some View {
        if let headlineText {
            VStack(alignment: .leading, spacing: 2.5) {
                Text(headlineText)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineSpacing(2)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let triggerLine {
                    Text(triggerLine)
                        .font(.system(size: 10))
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

    @ViewBuilder
    private func multicaHeaderBadges(_ issue: MulticaIssueContext) -> some View {
        let identifier = issue.identifier?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trigger = issue.triggerLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let repo = issue.targetRepo?.trimmingCharacters(in: .whitespacesAndNewlines)

        HStack(spacing: 4) {
            if let identifier, !identifier.isEmpty {
                Text(identifier)
                    .font(.system(size: 8.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.sky.opacity(0.14))
                    )
                    .fixedSize()
            }

            if let trigger, !trigger.isEmpty {
                Text(trigger)
                    .font(.system(size: 8.5, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(Color.white.opacity(0.07))
                    )
                    .fixedSize()
            }

            if let repo, !repo.isEmpty {
                HStack(spacing: 2.5) {
                    Image(systemName: "folder")
                        .font(.system(size: 7.5, weight: .medium))
                    Text(repo)
                        .font(.system(size: 8.5, weight: .medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .foregroundStyle(PulsePalette.metaText)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(Color.white.opacity(0.05))
                )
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

        return HStack(alignment: .center, spacing: 5) {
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
                    stuckThresholdSeconds: .infinity,
                    isPaused: !store.visualExpanded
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

    @ViewBuilder
    private var liveTelemetryLabel: some View {
        if let telemetry = wave.liveTelemetry,
           let summary = WaveTelemetryFormatter.compactSummary(telemetry) {
            let tint: Color = {
                guard let alert = telemetry.budgetAlert else { return PulsePalette.tertiaryText }
                return alert.isRed ? PulsePalette.coral : PulsePalette.warn
            }()

            HStack(alignment: .center, spacing: 5) {
                Text("·")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(PulsePalette.tertiaryText)

                Text(summary)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .help(WaveTelemetryFormatter.tooltipText(telemetry))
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

    // MARK: - ②.5 运行中进度广播（v1.0）

    @ViewBuilder
    private var progressNoteBlock: some View {
        if wave.isRunning,
           let rawNote = wave.liveProgressNote?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawNote.isEmpty {
            let canExpand = rawNote.count > 70
            let content = HStack(alignment: .top, spacing: 6) {
                Image(systemName: "text.bubble")
                    .font(.system(size: 9, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.50))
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
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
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

/// 状态行末尾无边框极轻 `↗` 按钮：平时仅显 `· ↗`，悬停平滑亮白显 `回窗口 ↗`。
private struct JumpToHostInlineButton: View {
    var helpText: String = "点击切换到对应的 Agent 宿主窗口面板"
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Text("·")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(
                        isHovered ? Color.white.opacity(0.65) : Color.white.opacity(0.42)
                    )

                if isHovered {
                    Text("回窗口")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.92))
                        .lineLimit(1)
                        .fixedSize()
                        .transition(.opacity)
                }

                Image(systemName: "arrow.up.right")
                    .font(.system(size: 9.5, weight: isHovered ? .semibold : .medium))
                    .foregroundStyle(
                        isHovered ? Color.white.opacity(0.92) : Color.white.opacity(0.42)
                    )
            }
            .padding(.vertical, 2)
            .padding(.horizontal, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(TactileActionButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.15)) {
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
    }
}

/// 统一无边框裸 3D 手办按钮（方案 C 56pt / 方案 A 50pt 共用）：点击直接触发 AI 解读，不可解读时可爱微弹并提示。
private struct InteractiveMascotNarrateButton: View {
    let agentType: String
    let isProcessing: Bool
    let size: CGFloat
    let canDiagnose: Bool
    let isInterpreted: Bool
    let isDiagnosing: Bool
    let onTriggerDiagnosis: () -> Void

    @State private var isHovered = false
    @State private var bounceScale: CGFloat = 1.0
    @State private var bounceOffsetY: CGFloat = 0
    @State private var showUnavailableTapHint = false
    @State private var unavailableHintTask: Task<Void, Never>?

    private var hintText: String? {
        if isDiagnosing {
            return "✨ 解读中…"
        }
        if showUnavailableTapHint {
            return "结束后戳我解读"
        }
        if isHovered {
            if canDiagnose {
                return isInterpreted ? "✨ 重新解读" : "✨ 点我解读"
            }
            return "结束后可解读"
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
        if canDiagnose {
            return isInterpreted
                ? "点击 3D 手办重新用 DeepSeek 生成大白话解读（右键可回原窗口）"
                : "点击 3D 手办按需用 DeepSeek 生成大白话解读（右键可回原窗口）"
        }
        return "任务结束后点击 3D 手办触发 AI 解读（右键可回原窗口）"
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
            AgentLogoView(agentType: agentType, isProcessing: isProcessing, size: size)
                .frame(width: size, height: size, alignment: .center)
                .scaleEffect((isHovered ? 1.04 : 1.0) * bounceScale)
                .offset(y: (isHovered ? -1.5 : 0) + bounceOffsetY)
                .overlay(alignment: .bottom) {
                    if let hintText {
                        Text(hintText)
                            .font(.system(size: 8.5, weight: .medium))
                            .foregroundStyle(hintColor)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(Color(red: 0.08, green: 0.10, blue: 0.14).opacity(0.92))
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
            withAnimation(.spring(response: 0.22, dampingFraction: 0.78)) {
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
        withAnimation(.spring(response: 0.18, dampingFraction: 0.45)) {
            bounceScale = 1.13
            bounceOffsetY = -4
        }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(150))
            withAnimation(.spring(response: 0.28, dampingFraction: 0.52)) {
                bounceScale = 1.0
                bounceOffsetY = 0
            }
        }
        withAnimation(.easeOut(duration: 0.14)) {
            showUnavailableTapHint = true
        }
        unavailableHintTask?.cancel()
        unavailableHintTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.18)) {
                showUnavailableTapHint = false
            }
        }
    }
}
