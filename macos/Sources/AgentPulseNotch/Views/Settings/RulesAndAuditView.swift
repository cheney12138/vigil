import AppKit
import ApplicationServices
import SwiftUI

// ============================================================================
// RulesAndAuditView — Vigil「审批与门禁」工作台
//
// 设计与渲染红线：
// 1. 全文件不使用 `.shadow(...)`、`.blur(...)` 与 `.compositingGroup()`；
// 2. 不使用渐变文字或 emoji 图标，统一使用 SF Symbols；
// 3. 列表统一使用 `LazyVStack`，确保 120Hz 滚动丝滑流畅；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum ApprovalRulesSubtab: String, CaseIterable, Identifiable {
    case vigilPreGate
    case hostNativeForward
    case auditLedger

    var id: String { rawValue }

    var title: String {
        switch self {
        case .vigilPreGate: return "Vigil 前置拦截"
        case .hostNativeForward: return "GUI / TUI 原生转发"
        case .auditLedger: return "审计记录"
        }
    }
}

enum ApprovalAuditSourceFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case vigilPolicy
    case hostNative

    var title: String {
        switch self {
        case .all: return "全部来源"
        case .vigilPolicy: return "Vigil 前置拦截"
        case .hostNative: return "宿主原生转发"
        }
    }
}

enum ApprovalAuditRiskFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case high
    case medium
    case low

    var title: String {
        switch self {
        case .all: return "全部"
        case .high: return "高危"
        case .medium: return "中危"
        case .low: return "低危"
        }
    }
}

enum ApprovalAuditOutcomeFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case allow
    case denyOrBlock
    case timeout

    var title: String {
        switch self {
        case .all: return "全部"
        case .allow: return "已放行"
        case .denyOrBlock: return "拒绝/拦截"
        case .timeout: return "超时"
        }
    }
}

enum ApprovalAuditFilter {
    static func source(for record: ApprovalAuditRecord) -> ApprovalAuditSourceFilter {
        if record.ruleId != nil
            || record.outcome == .policyBlock
            || record.outcome == .policyConfirm
            || record.outcome == .denyAndRule
        {
            return .vigilPolicy
        }
        return .hostNative
    }

    static func filter(
        records: [ApprovalAuditRecord],
        riskFilter: ApprovalAuditRiskFilter,
        outcomeFilter: ApprovalAuditOutcomeFilter,
        sourceFilter: ApprovalAuditSourceFilter = .all
    ) -> [ApprovalAuditRecord] {
        records.filter { record in
            let matchesSource: Bool = switch sourceFilter {
            case .all:
                true
            case .vigilPolicy:
                source(for: record) == .vigilPolicy
            case .hostNative:
                source(for: record) == .hostNative
            }
            guard matchesSource else { return false }

            let matchesRisk: Bool = switch riskFilter {
            case .all:
                true
            case .high:
                record.riskLevel == .high
            case .medium:
                record.riskLevel == .medium
            case .low:
                record.riskLevel == .low
            }
            guard matchesRisk else { return false }

            let matchesOutcome: Bool = switch outcomeFilter {
            case .all:
                true
            case .allow:
                record.outcome == .allow
                    || record.outcome == .alwaysAllow
                    || record.outcome == .autoAllow
            case .denyOrBlock:
                record.outcome == .deny
                    || record.outcome == .denyAndRule
                    || record.outcome == .policyBlock
            case .timeout:
                record.outcome == .timeout
            }
            return matchesOutcome
        }
    }
}

enum CommandGuardRegexValidator {
    struct ValidationResult: Equatable, Sendable {
        let isValid: Bool
        let errorMessage: String?
    }

    static func validate(_ rawPattern: String) -> ValidationResult {
        let trimmed = rawPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ValidationResult(isValid: false, errorMessage: nil)
        }
        do {
            _ = try NSRegularExpression(pattern: trimmed)
            return ValidationResult(isValid: true, errorMessage: nil)
        } catch {
            return ValidationResult(
                isValid: false,
                errorMessage: "正则表达式语法无效，请检查括号、字符集或转义"
            )
        }
    }
}

struct BalancedGuardrailRule: Identifiable, Equatable, Sendable {
    let id: String
    let shortTitle: String
    let pattern: String
    let action: String   // "deny" or "confirm"
    let reason: String
}

enum BalancedGuardrailPack {
    static let rules: [BalancedGuardrailRule] = [
        BalancedGuardrailRule(
            id: "vigil-preset-deny-force-push",
            shortTitle: "禁止强推",
            pattern: #"\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|-f\b)"#,
            action: "deny",
            reason: "禁止 git push -f / --force 覆盖远端历史"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-merge-to-master",
            shortTitle: "非主干合入 master",
            pattern: #"\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b"#,
            action: "confirm",
            reason: "禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-git-push",
            shortTitle: "远端推送确认",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "推送代码到远程仓库前需人工确认"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-destructive-git",
            shortTitle: "破坏性 Git 清理",
            pattern: #"\bgit\s+(?:reset\s+--hard\b|clean\s+-[^\n]*f|checkout\s+--\s+\.)"#,
            action: "confirm",
            reason: "git reset --hard / git clean -f 会丢失未提交改动，需人工确认"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-release-deploy",
            shortTitle: "发版 / 线上变更",
            pattern: #"\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\s+--prod|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)"#,
            action: "confirm",
            reason: "触发发版、发布或线上变更前需人工确认"
        ),
    ]

    static func missingRules(from existingRules: [PersistedCommandGuardSummary]) -> [BalancedGuardrailRule] {
        let existingIds = Set(existingRules.map(\.id))
        let existingPatterns = Set(existingRules.map { $0.pattern.trimmingCharacters(in: .whitespacesAndNewlines) })
        return rules.filter { preset in
            !existingIds.contains(preset.id) && !existingPatterns.contains(preset.pattern)
        }
    }

    static func isFullyInstalled(in existingRules: [PersistedCommandGuardSummary]) -> Bool {
        missingRules(from: existingRules).isEmpty
    }
}

private enum RuleAddScopeOption: String, CaseIterable, Hashable {
    case global
    case privateProject

    var title: String {
        switch self {
        case .global: return "全部仓库（全局）"
        case .privateProject: return "仅当前项目"
        }
    }
}

private enum RuleActionOption: String, CaseIterable, Hashable {
    case confirm
    case deny
    case allow

    var title: String {
        switch self {
        case .confirm: return "弹窗确认"
        case .deny: return "直接拦截"
        case .allow: return "静默放行"
        }
    }
}

private struct RuleScenarioPreset: Identifiable {
    let id: String
    let title: String
    let icon: String
    let pattern: String
    let action: RuleActionOption
    let reason: String

    static let presets: [RuleScenarioPreset] = [
        RuleScenarioPreset(
            id: "no-unapproved-git",
            title: "阻止擅自提交 / 推送",
            icon: "arrow.triangle.branch",
            pattern: #"\bgit\s+(?:commit|push)\b"#,
            action: .confirm,
            reason: "严禁擅自提交或推送代码，必须先经人工确认"
        ),
        RuleScenarioPreset(
            id: "deny-force-push",
            title: "禁止强制推送",
            icon: "exclamationmark.shield",
            pattern: #"\bgit\s+push\b[^\n]*(?:--force\b|-f\b)"#,
            action: .deny,
            reason: "禁止 git push -f 覆盖远端历史"
        ),
        RuleScenarioPreset(
            id: "confirm-merge-to-master",
            title: "非主干合入 master 需审批",
            icon: "arrow.triangle.merge",
            pattern: #"\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b"#,
            action: .confirm,
            reason: "禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行"
        ),
        RuleScenarioPreset(
            id: "confirm-release",
            title: "发版 / 部署前确认",
            icon: "shippingbox",
            pattern: #"\b(?:mcak\s+release|npm\s+publish|vercel\s+--prod|deploy)\b"#,
            action: .confirm,
            reason: "触发发版或部署操作前需人工确认"
        ),
        RuleScenarioPreset(
            id: "confirm-force-delete",
            title: "禁止强制删除",
            icon: "trash.slash",
            pattern: #"\brm\s+-[^\n]*r[^\n]*f"#,
            action: .confirm,
            reason: "强制删除文件不可恢复，需人工确认"
        ),
    ]
}

struct RulesAndAuditView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel?
    let accessibilityMonitor: AccessibilityTrustMonitor?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var selectedSubtab: ApprovalRulesSubtab
    @State private var isAddingRule = false
    @State private var selectedPresetId: String?
    @State private var addScope: RuleAddScopeOption = .global
    @State private var addAction: RuleActionOption = .confirm
    @State private var newPattern = ""
    @State private var newReason = ""

    @State private var sourceFilter: ApprovalAuditSourceFilter = .all
    @State private var riskFilter: ApprovalAuditRiskFilter = .all
    @State private var outcomeFilter: ApprovalAuditOutcomeFilter = .all

    init(
        store: PulseStore,
        navigation: SettingsNavigationModel? = nil,
        accessibilityMonitor: AccessibilityTrustMonitor? = nil,
        initialSubtab: ApprovalRulesSubtab = .vigilPreGate
    ) {
        self.store = store
        self.navigation = navigation
        self.accessibilityMonitor = accessibilityMonitor
        self._selectedSubtab = State(initialValue: initialSubtab)
    }

    private var activeWorkspace: WorkspaceSummary? {
        if let selectedId = store.selectedWorkspaceId,
           let matched = store.workspaces.first(where: { $0.id == selectedId && !$0.cwd.isEmpty }) {
            return matched
        }
        return store.workspaces.first(where: { !$0.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    }

    private var availableScopeOptions: [RuleAddScopeOption] {
        if activeWorkspace != nil {
            return [.global, .privateProject]
        }
        return [.global]
    }

    private var persistedRules: [PersistedCommandGuardSummary] {
        store.approvalAudit.persistedRules
    }

    private var userRules: [PersistedCommandGuardSummary] {
        persistedRules.filter { $0.scope != .repo }
    }

    private var repoRules: [PersistedCommandGuardSummary] {
        persistedRules.filter { $0.scope == .repo }
    }

    private var activePreGateCount: Int {
        persistedRules.filter(\.enabled).count
            + (store.headlessGitGuardEnabled ? 1 : 0)
            + (store.dangerousCommandGuardEnabled ? 1 : 0)
    }

    private var installedHookCount: Int {
        store.agentSources.filter { $0.hookSupported && $0.hookInstalled }.count
    }

    private var isAccessibilityTrusted: Bool {
        accessibilityMonitor?.isTrusted ?? AXIsProcessTrusted()
    }

    private var tuiHookSources: [AgentSourceStatus] {
        store.agentSources.filter {
            $0.hookSupported && $0.id != ManagedAgentSourceId.antigravity.rawValue
        }
    }

    private var allHookIssues: [(source: AgentSourceStatus, issue: ThirdPartyHookIssue)] {
        store.agentSources.flatMap { source in
            source.hookIssues.map { (source: source, issue: $0) }
        }
    }

    private var filteredAuditRecords: [ApprovalAuditRecord] {
        Array(
            ApprovalAuditFilter.filter(
                records: store.approvalAudit.records,
                riskFilter: riskFilter,
                outcomeFilter: outcomeFilter,
                sourceFilter: sourceFilter
            ).prefix(40)
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsPageHeader(
                title: "审批与门禁",
                subtitle: "分清「Vigil 前置拦截」与「宿主原生弹窗转发」，一眼看清当前生效的规则与接入状态。"
            )

            pipelineOverviewSection
                .padding(.top, 16)

            subtabPickerBar
                .padding(.top, 16)

            switch selectedSubtab {
            case .vigilPreGate:
                vigilPreGateContent
            case .hostNativeForward:
                hostNativeForwardContent
            case .auditLedger:
                auditLedgerContent
            }
        }
        .onAppear {
            store.refreshApprovalAudit()
            accessibilityMonitor?.startPolling()
        }
        .onDisappear {
            isAddingRule = false
            accessibilityMonitor?.stopPolling()
        }
        .onChange(of: isAddingRule) { _, isShowing in
            if !isShowing {
                resetAddRuleForm()
            }
        }
        .onChange(of: selectedSubtab) { _, next in
            if next != .vigilPreGate && isAddingRule {
                isAddingRule = false
            }
        }
    }

    // MARK: - Top Pipeline Overview (2-Gate Mental Model)

    private var pipelineOverviewSection: some View {
        HStack(alignment: .center, spacing: 12) {
            pipelineGateCard(
                icon: "shield.lefthalf.filled",
                title: "Vigil 前置增强拦截",
                statusTitle: "已生效 \(activePreGateCount) 项",
                statusTint: activePreGateCount > 0 ? PulsePalette.emerald : Color.white.opacity(0.60),
                accentTint: PulsePalette.amber,
                isActive: selectedSubtab == .vigilPreGate,
                explanation: "命中以下规则时，无论宿主是否开启 Auto / YOLO，都会由 Vigil 提前拦下（硬拒绝或弹灵动岛确认）。",
                examples: ["git commit / push", "pkill -9", "无窗防乱推"]
            ) {
                selectSubtab(.vigilPreGate)
            }

            pipelineGateCard(
                icon: "macwindow.on.rectangle",
                title: "宿主原生弹窗转发",
                statusTitle: "\(installedHookCount) 个 Hook · \(isAccessibilityTrusted ? "AGY 已授权" : "AGY 未授权")",
                statusTint: (installedHookCount > 0 && isAccessibilityTrusted) ? PulsePalette.emerald : PulsePalette.sky,
                accentTint: PulsePalette.sky,
                isActive: selectedSubtab == .hostNativeForward,
                explanation: "Claude / Codex 通过 Hook 直接在灵动岛审批；AGY 在切出或后台卡住时推送提醒并一键回原窗口。",
                examples: ["AGY 沙盒提权", "Claude/Codex 命令确认", "多选问答"]
            ) {
                selectSubtab(.hostNativeForward)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func pipelineGateCard(
        icon: String,
        title: String,
        statusTitle: String,
        statusTint: Color,
        accentTint: Color,
        isActive: Bool,
        explanation: String,
        examples: [String],
        onTap: @escaping () -> Void
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)

        return Button(action: onTap) {
            VStack(alignment: .leading, spacing: 9) {
                HStack(alignment: .center, spacing: 7) {
                    Image(systemName: icon)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(accentTint)
                        .frame(width: 20, height: 20)
                        .background(
                            Circle()
                                .fill(accentTint.opacity(0.16))
                                .overlay(
                                    Circle()
                                        .stroke(accentTint.opacity(0.38), lineWidth: 1)
                                )
                        )

                    Text(title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)
                        .minimumScaleFactor(0.84)

                    Spacer(minLength: 4)

                    statusPill(title: statusTitle, tint: statusTint)
                }

                Text(explanation)
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2.5)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                Spacer(minLength: 0)

                VigilFlowChipLayout(spacing: 6, lineSpacing: 5) {
                    ForEach(examples, id: \.self) { example in
                        Text(example)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(Color.white.opacity(0.70))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(
                                RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                                    .fill(Color.white.opacity(0.05))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                                            .stroke(Color.white.opacity(0.08), lineWidth: 1)
                                    )
                            )
                            .fixedSize()
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(
                shape.fill(VigilSettingsTheme.groupBackground)
            )
            .clipShape(shape)
            .overlay(
                shape.stroke(
                    accentTint.opacity(isActive ? 0.36 : 0.18),
                    lineWidth: isActive ? 1.2 : 1
                )
            )
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - Subtab Picker

    private var subtabPickerBar: some View {
        VigilSegmentedPicker(
            options: ApprovalRulesSubtab.allCases,
            selection: selectedSubtab,
            titleForOption: { subtab in
                switch subtab {
                case .vigilPreGate:
                    return "\(subtab.title) (\(activePreGateCount))"
                case .hostNativeForward:
                    return subtab.title
                case .auditLedger:
                    let count = store.approvalAudit.records.count
                    return count > 0 ? "\(subtab.title) (\(count))" : subtab.title
                }
            },
            expands: false
        ) { next in
            selectSubtab(next)
        }
    }

    private func selectSubtab(_ subtab: ApprovalRulesSubtab) {
        withAnimation(
            reduceMotion
                ? .easeOut(duration: 0.14)
                : .spring(response: 0.24, dampingFraction: 0.84)
        ) {
            selectedSubtab = subtab
        }
    }

    // MARK: - Subtab 1: Vigil 前置拦截

    @ViewBuilder
    private var vigilPreGateContent: some View {
        builtInPreGateSection
        userRulesSection
        if !repoRules.isEmpty {
            repoRulesSection
        }
    }

    private var builtInPreGateSection: some View {
        VigilSettingsSection("开箱即用的内置增强开关（无需写正则）", isFirst: true) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 18) {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            Text("无窗运行时防乱推门禁")
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .fixedSize(horizontal: false, vertical: true)

                            statusPill(title: "仅限无窗托管", tint: PulsePalette.sky)
                        }

                        Text("对 Multica 等无窗编排会话生效：模型尝试 git commit / git push 时强转灵动岛确认，拒绝理由直注模型纠偏。对本地 GUI / TUI 零影响。")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineSpacing(2.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    VigilAnimatedToggle(
                        isOn: store.headlessGitGuardEnabled,
                        accessibilityTitle: "无窗运行时防乱推门禁"
                    ) { enabled in
                        store.setHeadlessGitGuardEnabled(enabled)
                    }
                    .layoutPriority(1)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "全宿主高危终端命令二次确认",
                description: "开启后，对 Pi / Antigravity 的 rm -rf（自动豁免 /tmp）、git push -f、git reset --hard、sudo 弹出「Vigil 高危拦截」确认卡。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.dangerousCommandGuardEnabled,
                    accessibilityTitle: "全宿主高危终端命令二次确认"
                ) { enabled in
                    store.setDangerousCommandGuardEnabled(enabled)
                }
            }
        }
    }

    private var userRulesSection: some View {
        VigilSettingsSection("我配置的前置规则（全局 & 项目私有）") {
            HStack(alignment: .center, spacing: 12) {
                Text(
                    userRules.isEmpty
                        ? "支持按常用场景一键添加规则，修改立即热生效。"
                        : "共 \(userRules.count) 条个人前置规则（启用 \(userRules.filter(\.enabled).count) 条 · 修改即热生效）"
                )
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .fixedSize(horizontal: false, vertical: true)

                Spacer(minLength: 8)

                HStack(spacing: 8) {
                    VigilActionButton(
                        title: isAddingRule ? "收起表单" : "添加前置规则",
                        icon: isAddingRule ? "chevron.up" : "plus",
                        tone: isAddingRule ? .neutral : .primary
                    ) {
                        withAnimation(
                            reduceMotion
                                ? .easeOut(duration: 0.14)
                                : .spring(response: 0.24, dampingFraction: 0.84)
                        ) {
                            isAddingRule.toggle()
                        }
                    }

                    VigilActionButton(
                        title: "打开 rules.json",
                        icon: "doc.text",
                        tone: .neutral
                    ) {
                        openGlobalRulesFile()
                    }
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            VigilSettingsDivider()
            balancedPresetPackStrip

            if isAddingRule {
                VigilSettingsDivider()
                inlineAddRuleForm
            }

            VigilSettingsDivider()

            if userRules.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.84))
                        .frame(width: 28, height: 28)

                    Text("暂未添加个人自定义前置规则。点击右上角「+ 添加前置规则」即可 1 键套用常用防误操作模板。")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 16)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(userRules.enumerated()), id: \.element.id) { index, rule in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        humanFirstRuleRow(rule, isReadOnlyRepo: false)
                    }
                }
            }
        }
    }

    private var balancedPresetPackStrip: some View {
        let missing = BalancedGuardrailPack.missingRules(from: userRules)

        return HStack(alignment: .center, spacing: 14) {
            Image(systemName: "wand.and.stars")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(PulsePalette.sky)
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.28), lineWidth: 1)
                        )
                )

            VStack(alignment: .leading, spacing: 6) {
                Text("日常稳妥护栏（推荐折中模板）")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                Text("默认不拦截日常开发，仅对强推、非主干合入 master、推送远端、硬重置与发版部署兜底，写入全局配置且随时可单条增删。")
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)

                VigilFlowChipLayout(spacing: 6, lineSpacing: 5) {
                    ForEach(BalancedGuardrailPack.rules) { preset in
                        let chipTint = preset.action == "deny" ? PulsePalette.coral : PulsePalette.amber
                        Text(preset.shortTitle)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(chipTint)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(
                                RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                                    .fill(chipTint.opacity(0.12))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                                            .stroke(chipTint.opacity(0.26), lineWidth: 1)
                                    )
                            )
                            .fixedSize()
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Group {
                if missing.isEmpty {
                    statusPill(title: "已配置推荐模板", tint: PulsePalette.emerald)
                } else {
                    VigilActionButton(
                        title: missing.count == BalancedGuardrailPack.rules.count ? "一键配置 \(BalancedGuardrailPack.rules.count) 条" : "补齐剩余 \(missing.count) 条",
                        icon: "wand.and.stars",
                        tone: .primary
                    ) {
                        for preset in missing {
                            store.upsertPolicyRule(
                                scope: .global,
                                cwd: nil,
                                ruleId: preset.id,
                                pattern: preset.pattern,
                                action: preset.action,
                                reason: preset.reason,
                                enabled: true
                            )
                        }
                        store.showToast("已一键配置推荐护栏模板（\(missing.count) 条），修改即热生效")
                    }
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var repoRulesSection: some View {
        VigilSettingsSection("项目仓库自带红线（只读 · 已自动生效）") {
            HStack(spacing: 8) {
                Image(systemName: "folder.badge.gearshape")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PulsePalette.sky.opacity(0.85))
                Text("以下规则来自项目仓库的 .agentpulse/rules.json，随仓库版本控制自动生效；如需修改请点击右侧打开源文件。")
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, alignment: .leading)

            VigilSettingsDivider()

            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(repoRules.enumerated()), id: \.element.id) { index, rule in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    humanFirstRuleRow(rule, isReadOnlyRepo: true)
                }
            }
        }
    }

    private var inlineAddRuleForm: some View {
        let trimmedPattern = newPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedReason = newReason.trimmingCharacters(in: .whitespacesAndNewlines)
        let regexValidation = CommandGuardRegexValidator.validate(newPattern)
        let hasInvalidRegex = !trimmedPattern.isEmpty && !regexValidation.isValid
        let canSave = !trimmedPattern.isEmpty && regexValidation.isValid && !trimmedReason.isEmpty

        return VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text("快速场景模板（点一下自动填好，不用手写正则）")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                LazyVGrid(
                    columns: [
                        GridItem(.flexible(), spacing: 8),
                        GridItem(.flexible(), spacing: 8),
                    ],
                    spacing: 8
                ) {
                    ForEach(RuleScenarioPreset.presets) { preset in
                        let isSelected = selectedPresetId == preset.id
                        Button {
                            selectedPresetId = preset.id
                            newReason = preset.reason
                            newPattern = preset.pattern
                            addAction = preset.action
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: preset.icon)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(isSelected ? PulsePalette.sky : Color.white.opacity(0.72))
                                    .frame(width: 18)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(preset.title)
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                                        .lineLimit(1)
                                    Text(preset.action == .deny ? "直接拦截" : "弹窗确认")
                                        .font(.system(size: 10.5, weight: .medium))
                                        .foregroundStyle(preset.action == .deny ? PulsePalette.coral.opacity(0.88) : PulsePalette.amber.opacity(0.88))
                                }

                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(isSelected ? PulsePalette.sky.opacity(0.12) : Color.white.opacity(0.04))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(
                                        isSelected ? PulsePalette.sky.opacity(0.40) : Color.white.opacity(0.09),
                                        lineWidth: 1
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text("人话说明")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 78, alignment: .leading)

                    TextField("必填，例如：部署生产前必须确认", text: $newReason)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.black.opacity(0.28))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(Color.white.opacity(0.12), lineWidth: 1)
                        )
                }

                HStack(alignment: .center, spacing: 10) {
                    Text("命中动作")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 78, alignment: .leading)

                    VigilSegmentedPicker(
                        options: RuleActionOption.allCases,
                        selection: addAction,
                        titleForOption: \.title,
                        expands: false
                    ) { next in
                        addAction = next
                    }

                    Spacer(minLength: 0)
                }

                HStack(alignment: .center, spacing: 10) {
                    Text("生效范围")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 78, alignment: .leading)

                    VigilSegmentedPicker(
                        options: availableScopeOptions,
                        selection: availableScopeOptions.contains(addScope) ? addScope : .global,
                        titleForOption: { option in
                            if option == .privateProject, let project = activeWorkspace?.projectName, !project.isEmpty {
                                return "仅当前项目（\(project)）"
                            }
                            return option.title
                        },
                        expands: false
                    ) { next in
                        addScope = next
                    }

                    Spacer(minLength: 0)
                }

                HStack(alignment: .center, spacing: 10) {
                    Text("匹配命令正则")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 78, alignment: .leading)

                    TextField(#"例如：\bgit\s+push\b[^\n]*--force"#, text: $newPattern)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.84))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.black.opacity(0.28))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(
                                    hasInvalidRegex
                                        ? PulsePalette.coral.opacity(0.68)
                                        : Color.white.opacity(0.10),
                                    lineWidth: 1
                                )
                        )
                }

                if hasInvalidRegex, let errorMessage = regexValidation.errorMessage {
                    HStack(alignment: .center, spacing: 6) {
                        Color.clear
                            .frame(width: 78, height: 1)

                        HStack(spacing: 5) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.system(size: 11, weight: .semibold))
                            Text(errorMessage)
                                .font(.system(size: 11, weight: .medium))
                        }
                        .foregroundStyle(PulsePalette.coral.opacity(0.92))
                    }
                }
            }

            HStack(spacing: 8) {
                if hasInvalidRegex {
                    Text("请先修正上方的正则表达式语法错误")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(PulsePalette.coral.opacity(0.88))
                } else if !canSave {
                    Text("请先选择上方模板，或填写「人话说明」与「匹配命令正则」")
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.46))
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    resetAddRuleForm()
                    isAddingRule = false
                }

                VigilActionButton(
                    title: "保存并立即生效",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard canSave else { return }
                    let resolvedScope: PolicyRuleScope = (addScope == .privateProject && activeWorkspace != nil)
                        ? .privateProject
                        : .global
                    let resolvedCwd = resolvedScope == .privateProject ? activeWorkspace?.cwd : nil
                    store.upsertPolicyRule(
                        scope: resolvedScope,
                        cwd: resolvedCwd,
                        ruleId: nil,
                        pattern: trimmedPattern,
                        action: addAction.rawValue,
                        reason: trimmedReason,
                        enabled: true
                    )
                    resetAddRuleForm()
                    isAddingRule = false
                }
                .disabled(!canSave)
                .opacity(canSave ? 1.0 : 0.45)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(Color.white.opacity(0.02))
    }

    private func humanFirstRuleRow(
        _ rule: PersistedCommandGuardSummary,
        isReadOnlyRepo: Bool
    ) -> some View {
        let actionMeta = Self.ruleActionMeta(rule.action)
        let trimmedReason = rule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let primaryHeadline = trimmedReason.isEmpty ? rule.pattern : trimmedReason
        let projectLabel = rule.projectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scopeBadgeTitle: String = {
            switch rule.scope {
            case .global:
                return "全局"
            case .privateProject:
                if let projectLabel, !projectLabel.isEmpty {
                    return "项目 · \(projectLabel)"
                }
                return "当前项目"
            case .repo:
                if let projectLabel, !projectLabel.isEmpty {
                    return projectLabel
                }
                return "仓库红线"
            }
        }()
        let scopeTint: Color = {
            switch rule.scope {
            case .global: return PulsePalette.sky
            case .privateProject: return PulsePalette.emerald
            case .repo: return Color.white.opacity(0.72)
            }
        }()

        return HStack(alignment: .center, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text(primaryHeadline)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowTitle : Color.white.opacity(0.45))
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 7) {
                    statusPill(title: actionMeta.title, tint: actionMeta.tint)
                    statusPill(title: scopeBadgeTitle, tint: scopeTint)

                    if rule.hitCount > 0 {
                        Text("命中 \(rule.hitCount) 次")
                            .font(.system(size: 11, weight: .medium))
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.sky.opacity(0.88))
                            .fixedSize()
                    }

                    Text(rule.pattern)
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(rule.enabled ? 0.46 : 0.30))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 10) {
                if isReadOnlyRepo {
                    if !rule.filePath.isEmpty {
                        VigilActionButton(title: "打开源文件", icon: "arrow.up.forward.square", tone: .neutral) {
                            AgentInstructionFileResolver.openFileURL(URL(fileURLWithPath: rule.filePath))
                        }
                    }
                } else {
                    VigilAnimatedToggle(
                        isOn: rule.enabled,
                        accessibilityTitle: "启用规则 \(primaryHeadline)"
                    ) { next in
                        store.upsertPolicyRule(
                            scope: rule.scope,
                            cwd: rule.cwd,
                            ruleId: rule.id,
                            pattern: rule.pattern,
                            action: rule.action,
                            reason: rule.reason,
                            enabled: next
                        )
                    }

                    Button {
                        store.deletePolicyRule(filePath: rule.filePath, ruleId: rule.id)
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(PulsePalette.coral.opacity(0.88))
                            .frame(width: 28, height: 28)
                            .background(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .fill(PulsePalette.coral.opacity(0.10))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(PulsePalette.coral.opacity(0.24), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("删除此规则")
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - Subtab 2: GUI / TUI 原生转发

    @ViewBuilder
    private var hostNativeForwardContent: some View {
        let issues = allHookIssues
        if !issues.isEmpty {
            hookIssuesHealthSection(issues: issues, isFirst: true)
        }
        hostNativeSetupSection(isFirst: issues.isEmpty)
        forwardingPolicySection
        sessionAllowlistSection
    }

    private func hookIssuesHealthSection(
        issues: [(source: AgentSourceStatus, issue: ThirdPartyHookIssue)],
        isFirst: Bool
    ) -> some View {
        VigilSettingsSection("第三方 Hook 健康体检", isFirst: isFirst) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(issues.enumerated()), id: \.offset) { index, entry in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    hookIssueRow(source: entry.source, issue: entry.issue)
                }
            }
        }
    }

    private func hookIssueRow(source: AgentSourceStatus, issue: ThirdPartyHookIssue) -> some View {
        let sourceName = AgentBrand.displayName(for: source.id)
        let isBroken = issue.isBrokenBinary
        let tint = isBroken ? PulsePalette.coral : PulsePalette.amber
        let iconName = isBroken ? "exclamationmark.triangle.fill" : "exclamationmark.circle"
        let pillTitle = isBroken ? "程序已失效" : "并存冲突提示"
        let trimmedMissingPath = issue.missingPath?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedConfigPath = source.hookConfigPath?.trimmingCharacters(in: .whitespacesAndNewlines)

        return HStack(alignment: .center, spacing: 14) {
            Image(systemName: iconName)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(tint.opacity(0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(tint.opacity(0.28), lineWidth: 1)
                        )
                )

            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 8) {
                    Text("\(sourceName) · 第三方 Hook「\(issue.name)」")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    statusPill(title: pillTitle, tint: tint)
                }

                Text(issue.message)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)

                if let missingPath = trimmedMissingPath, !missingPath.isEmpty {
                    Text(missingPath)
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.56))
                        .lineLimit(2)
                        .truncationMode(.middle)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if let configPath = trimmedConfigPath, !configPath.isEmpty {
                VigilActionButton(
                    title: "打开配置文件",
                    icon: "doc.text",
                    tone: .neutral
                ) {
                    let expanded = (configPath as NSString).expandingTildeInPath
                    NSWorkspace.shared.open(URL(fileURLWithPath: expanded))
                }
                .layoutPriority(1)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func hostNativeSetupSection(isFirst: Bool) -> some View {
        VigilSettingsSection("各宿主原生审批接入一览（怎么配、哪些已生效）", isFirst: isFirst) {
            VStack(alignment: .leading, spacing: 4) {
                Text("TUI / 协议 Hook 宿主")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                Text("Claude Code / Codex / Pi：通过 Hook 管道直接在灵动岛内点击放行或拒绝，无需切换焦点窗口。")
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, alignment: .leading)

            VigilSettingsDivider()

            if tuiHookSources.isEmpty {
                Text("暂未读取到 Hook 宿主状态；你也可以前往「Agent 接入」查看并挂载各宿主 Hook。")
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(tuiHookSources.enumerated()), id: \.element.id) { index, source in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        hookHostRow(source)
                    }
                }
            }

            VigilSettingsDivider()

            antigravityGuiHostBlock
        }
    }

    private func hookHostRow(_ source: AgentSourceStatus) -> some View {
        let displayName = AgentBrand.displayName(for: source.id)
        let isInFlight = store.inFlightSourceIds.contains(source.id)
        let statusMeta: (title: String, tint: Color) = {
            if source.hookInstalled {
                return ("Hook 已生效 · 后台静默转发", PulsePalette.emerald)
            }
            if source.detectedOnDisk {
                return ("未安装 Hook · 仅宿主原窗弹出", PulsePalette.amber)
            }
            return ("未检测到本机安装", Color.white.opacity(0.48))
        }()

        return HStack(alignment: .center, spacing: 14) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 8) {
                    Text(displayName)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    statusPill(title: statusMeta.title, tint: statusMeta.tint)
                }

                Text(Self.hookForwardSummary(for: source))
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Group {
                if !source.hookInstalled && source.detectedOnDisk {
                    VigilActionButton(
                        title: isInFlight ? "安装中…" : "一键安装 Hook",
                        icon: isInFlight ? "arrow.triangle.2.circlepath" : "link.badge.plus",
                        tone: .accent
                    ) {
                        store.toggleAgentSourceHook(sourceId: source.id, install: true)
                    }
                    .disabled(isInFlight)
                    .opacity(isInFlight ? 0.55 : 1.0)
                } else {
                    VigilActionButton(
                        title: "查看配置",
                        icon: "slider.horizontal.3",
                        tone: .neutral
                    ) {
                        navigation?.dataSourcesSubtab = .agents
                        navigation?.selectedTab = .dataSources
                    }
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var antigravityGuiHostBlock: some View {
        let trusted = isAccessibilityTrusted

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 14) {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 8) {
                        Text("GUI 桌面宿主（Antigravity）")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)

                        statusPill(
                            title: trusted
                                ? "辅助功能已授权 · 后台/切出自动提醒"
                                : "未授权辅助功能 · 仅提醒去原窗口",
                            tint: trusted ? PulsePalette.emerald : PulsePalette.amber
                        )
                    }

                    Text("Antigravity GUI（原生确认）：你在 AGY 当前窗口时不打扰；切去其他 App 或后台会话卡住时，灵动岛推送提醒并支持一键切回原窗口确认。")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if !trusted {
                    VigilActionButton(
                        title: "开启辅助功能",
                        icon: "lock.shield",
                        tone: .accent
                    ) {
                        PermissionDragOverlay.shared.openAccessibilitySettingsAndShow()
                    }
                    .layoutPriority(1)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }

    private var forwardingPolicySection: some View {
        VigilSettingsSection("弹窗转发与防打扰策略") {
            VigilSettingsRow(
                title: "前台宿主交互退让",
                description: "正停留在发起请求的 GUI 面板或 TUI 焦点窗口时，0ms 退让给宿主原生弹窗；在其他面板或后台窗口工作时才由灵动岛接管，绝不漏弹窗。"
            ) {
                VigilSegmentedPicker(
                    options: ForegroundDeferralMode.allCases,
                    selection: store.foregroundDeferralMode,
                    titleForOption: \.title,
                    expands: false
                ) { mode in
                    store.setForegroundDeferralMode(mode)
                }
            } footer: {
                HStack(spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.85))
                    Text(store.foregroundDeferralMode.summary)
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.62))
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 2)
            }
        }
    }

    private var sessionAllowlistSection: some View {
        let audit = store.approvalAudit

        return VigilSettingsSection("本次会话「始终允许」白名单（实时可撤销）") {
            if let notice = store.lastApprovalRuleNotice?.trimmingCharacters(in: .whitespacesAndNewlines),
               !notice.isEmpty {
                HStack(spacing: 7) {
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(PulsePalette.emerald)
                    Text(notice)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.84))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 11)
                .frame(maxWidth: .infinity, alignment: .leading)

                VigilSettingsDivider()
            }

            Text("仅展示通过 Vigil 记住的会话级同类放行；你在 AGY / Claude / Codex 原生弹窗点的 Always Allow 由对应宿主自行管理。")
                .font(.system(size: 11.5, weight: .regular))
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(2.5)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 11)
                .frame(maxWidth: .infinity, alignment: .leading)

            if !audit.activeRules.isEmpty {
                VigilSettingsDivider()

                HStack(spacing: 8) {
                    Text("共 \(audit.activeRules.count) 条生效中的会话白名单")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                    Spacer(minLength: 8)
                    Button {
                        store.clearAllAlwaysAllowRules()
                    } label: {
                        Text("全部清空")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(PulsePalette.coral.opacity(0.92))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                VigilSettingsDivider()

                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(audit.activeRules.enumerated()), id: \.element.id) { index, rule in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        HStack(spacing: 10) {
                            statusPill(
                                title: AgentBrand.displayName(for: rule.agentType),
                                tint: PulsePalette.sky
                            )

                            Text(rule.displayLabel.isEmpty ? rule.pattern : rule.displayLabel)
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .lineLimit(1)
                                .truncationMode(.middle)

                            Text("· \(rule.projectName) · 自动放行 \(rule.hitCount) 次")
                                .font(.system(size: 11.5, weight: .regular))
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .lineLimit(1)
                                .truncationMode(.tail)

                            Spacer(minLength: 8)

                            VigilActionButton(title: "撤销", tone: .neutral) {
                                store.revokeAlwaysAllowRule(sessionId: rule.sessionId, ruleKey: rule.ruleKey)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                    }
                }
            }
        }
    }

    // MARK: - Subtab 3: 审计记录

    private var auditLedgerContent: some View {
        let totalCount = store.approvalAudit.records.count
        let records = filteredAuditRecords

        return VigilSettingsSection("审批与拦截审计账本", isFirst: true) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    Text("最近 \(records.count) 条（总计 \(totalCount) 条）")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Spacer(minLength: 8)

                    VigilActionButton(title: "刷新", icon: "arrow.clockwise", tone: .neutral) {
                        store.refreshApprovalAudit()
                    }
                }

                VigilFlowChipLayout(spacing: 12, lineSpacing: 8) {
                    filterPillGroup(
                        label: "来源",
                        options: ApprovalAuditSourceFilter.allCases,
                        selection: sourceFilter,
                        title: \.title
                    ) { next in
                        sourceFilter = next
                    }

                    filterPillGroup(
                        label: "风险",
                        options: ApprovalAuditRiskFilter.allCases,
                        selection: riskFilter,
                        title: \.title
                    ) { next in
                        riskFilter = next
                    }

                    filterPillGroup(
                        label: "结果",
                        options: ApprovalAuditOutcomeFilter.allCases,
                        selection: outcomeFilter,
                        title: \.title
                    ) { next in
                        outcomeFilter = next
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            VigilSettingsDivider()

            if records.isEmpty {
                HStack(spacing: 10) {
                    Text(
                        totalCount == 0
                            ? "暂无近期审批或拦截记录。后台触发权限确认或命中规则后会实时显示在这里。"
                            : "当前筛选条件下没有匹配记录。"
                    )
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.54))
                    .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    if totalCount > 0 {
                        VigilActionButton(title: "重置筛选", tone: .neutral) {
                            sourceFilter = .all
                            riskFilter = .all
                            outcomeFilter = .all
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(records.enumerated()), id: \.element.id) { index, record in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        auditRecordRow(record)
                    }
                }
            }
        }
    }

    private func auditRecordRow(_ record: ApprovalAuditRecord) -> some View {
        let riskMeta = Self.riskMeta(record.riskLevel)
        let outcomeColor = Self.outcomeColor(record.outcome)
        let isVigilRule = ApprovalAuditFilter.source(for: record) == .vigilPolicy

        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Circle()
                    .fill(outcomeColor)
                    .frame(width: 6, height: 6)

                statusPill(
                    title: isVigilRule ? "Vigil 规则" : "宿主原生",
                    tint: isVigilRule ? PulsePalette.amber : PulsePalette.sky
                )

                Text(record.headline.isEmpty ? record.toolName : record.headline)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(1)
                    .truncationMode(.tail)

                statusPill(title: riskMeta.title, tint: riskMeta.tint)
                statusPill(title: record.outcome.label, tint: outcomeColor)

                Spacer(minLength: 8)

                Text(Self.relativeTimeLabel(for: record.ts))
                    .font(.system(size: 11, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(0.46))
                    .lineLimit(1)
            }

            Text(Self.auditDetailLine(for: record))
                .font(.system(size: 11, weight: .regular, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.54))
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    // MARK: - Helpers

    private func statusPill(title: String, tint: Color) -> some View {
        Text(title)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(tint.opacity(0.13))
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(tint.opacity(0.28), lineWidth: 1)
            )
            .fixedSize()
    }

    private func filterPillGroup<Option: Hashable>(
        label: String,
        options: [Option],
        selection: Option,
        title: @escaping (Option) -> String,
        onSelect: @escaping (Option) -> Void
    ) -> some View {
        HStack(spacing: 5) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Color.white.opacity(0.48))

            HStack(spacing: 3) {
                ForEach(options, id: \.self) { option in
                    let isSelected = option == selection
                    Button {
                        onSelect(option)
                    } label: {
                        Text(title(option))
                            .font(.system(size: 11, weight: isSelected ? .semibold : .medium))
                            .foregroundStyle(
                                isSelected
                                    ? Color.white.opacity(0.96)
                                    : Color.white.opacity(0.60)
                            )
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(isSelected ? Color.white.opacity(0.13) : Color.clear)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(isSelected ? Color.white.opacity(0.18) : Color.clear, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .padding(2)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.black.opacity(0.28))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(Color.white.opacity(0.07), lineWidth: 1)
            )
        }
        .fixedSize()
    }

    private func resetAddRuleForm() {
        selectedPresetId = nil
        newPattern = ""
        newReason = ""
        addAction = .confirm
        addScope = .global
    }

    private func openGlobalRulesFile() {
        let fm = FileManager.default
        let fileURL: URL
        if let rawPath = store.approvalAudit.globalPolicyPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawPath.isEmpty {
            let expanded = (rawPath as NSString).expandingTildeInPath
            fileURL = URL(fileURLWithPath: expanded, isDirectory: false)
        } else {
            fileURL = fm.homeDirectoryForCurrentUser
                .appendingPathComponent(".agentpulse/rules.json", isDirectory: false)
        }

        if !fm.fileExists(atPath: fileURL.path) {
            let dirURL = fileURL.deletingLastPathComponent()
            try? fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
            if let data = "{\n  \"commandGuards\": []\n}\n".data(using: .utf8) {
                try? data.write(to: fileURL, options: .atomic)
            }
        }
        AgentInstructionFileResolver.openFileURL(fileURL)
    }

    private static func hookForwardSummary(for source: AgentSourceStatus) -> String {
        switch source.id {
        case ManagedAgentSourceId.claudeCode.rawValue:
            return "接管 Default/Auto 模式下的原生命令确认与 AskUserQuestion 问答，无需切窗。"
        case ManagedAgentSourceId.codex.rawValue:
            return "接管 Codex CLI 与桌面端 hooks.json 原生命令确认与问答，无需切窗。"
        case ManagedAgentSourceId.workbuddy.rawValue:
            return "接管 WorkBuddy settings.json 原生命令授权与问答弹窗，无需切窗。"
        case ManagedAgentSourceId.pi.rawValue:
            return "通过 Pi Vigil 扩展转发命令授权并联动前置高危拦截，无需切窗。"
        case ManagedAgentSourceId.dsh.rawValue:
            return "通过 Claude 兼容 Hook 转发 DeepSeek Harness 原生授权与问答，无需切窗。"
        default:
            return "接管该宿主原生命令确认与问答交互，后台静默同步至灵动岛。"
        }
    }

    private static func ruleActionMeta(_ rawAction: String) -> (title: String, tint: Color) {
        switch rawAction.lowercased() {
        case "deny":
            return ("硬拦截", PulsePalette.coral)
        case "allow":
            return ("放行", PulsePalette.emerald)
        default:
            return ("弹窗确认", PulsePalette.amber)
        }
    }

    private static func riskMeta(_ risk: ApprovalRiskLevel) -> (title: String, tint: Color) {
        switch risk {
        case .high:
            return ("高危", PulsePalette.coral)
        case .medium:
            return ("中危", PulsePalette.amber)
        case .low:
            return ("低危", PulsePalette.emerald)
        }
    }

    private static func outcomeColor(_ outcome: ApprovalAuditOutcome) -> Color {
        switch outcome {
        case .allow:
            return PulsePalette.emerald
        case .alwaysAllow, .autoAllow:
            return PulsePalette.sky
        case .deny, .denyAndRule, .policyBlock:
            return PulsePalette.coral
        case .policyConfirm:
            return PulsePalette.amber
        case .fallbackNative, .timeout:
            return Color.white.opacity(0.42)
        }
    }

    private static func auditDetailLine(for record: ApprovalAuditRecord) -> String {
        var parts: [String] = []
        let agent = AgentBrand.displayName(for: record.agentType)
        if !agent.isEmpty {
            parts.append(agent)
        }
        let project = record.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty {
            parts.append(project)
        }
        if let ruleId = record.ruleId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !ruleId.isEmpty {
            parts.append("rule:\(ruleId)")
        }
        if let rawCommand = record.command?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawCommand.isEmpty {
            let singleLine = rawCommand
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            let clipped = singleLine.count > 72 ? String(singleLine.prefix(72)) + "…" : singleLine
            parts.append(clipped)
        } else if let matched = record.matchedPattern?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !matched.isEmpty {
            parts.append(matched)
        }
        return parts.joined(separator: " · ")
    }

    private static func relativeTimeLabel(for rawTs: Double, now: Date = Date()) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "" }
        let tsMs = rawTs < 100_000_000_000 ? rawTs * 1000 : rawTs
        let deltaSeconds = max(0, Int((now.timeIntervalSince1970 * 1000 - tsMs) / 1000))
        if deltaSeconds < 60 { return "刚刚" }
        if deltaSeconds < 3600 { return "\(deltaSeconds / 60) 分钟前" }
        if deltaSeconds < 86400 { return "\(deltaSeconds / 3600) 小时前" }
        return "\(deltaSeconds / 86400) 天前"
    }
}

private struct VigilFlowChipLayout: Layout {
    var spacing: CGFloat = 6
    var lineSpacing: CGFloat = 6

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var rowWidth: CGFloat = 0
        var rowHeight: CGFloat = 0
        var totalHeight: CGFloat = 0
        var maxUsedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if rowWidth > 0 && rowWidth + spacing + size.width > maxWidth {
                totalHeight += rowHeight + lineSpacing
                maxUsedWidth = max(maxUsedWidth, rowWidth)
                rowWidth = size.width
                rowHeight = size.height
            } else {
                rowWidth = rowWidth > 0 ? (rowWidth + spacing + size.width) : size.width
                rowHeight = max(rowHeight, size.height)
            }
        }

        totalHeight += rowHeight
        maxUsedWidth = max(maxUsedWidth, rowWidth)
        return CGSize(
            width: maxWidth.isFinite ? maxWidth : maxUsedWidth,
            height: totalHeight
        )
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        var cursorX = bounds.minX
        var cursorY = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if cursorX > bounds.minX && cursorX + size.width > bounds.maxX {
                cursorX = bounds.minX
                cursorY += rowHeight + lineSpacing
                rowHeight = 0
            }
            subview.place(
                at: CGPoint(x: cursorX, y: cursorY),
                anchor: .topLeading,
                proposal: ProposedViewSize(size)
            )
            cursorX += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
