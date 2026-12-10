import SwiftUI

// ============================================================================
// LlmSettingsView — Vigil「数据源接入 → 模型接入」统一外部模型管理与多协议路由设置页
//
// 设计与渲染红线：
// 1. 严禁使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 折叠/展开与表单切换严禁使用 `.transition(.move(edge: .top))` 或 `matchedGeometryEffect`；
// 3. 严禁渲染明文 API Key（仅展示 `maskedApiKey` 或 `已配密钥` 文本；表单使用 `SecureField`）；
// 4. 窄屏基准：内容区卡片内宽 463pt，任何横向排布必须零溢出、零截断；
// 5. 说明文字加 `.fixedSize(horizontal: false, vertical: true)`，短操作标签不换行。
// ============================================================================

private struct LlmProfileEditorDraft: Equatable {
    var editingProfileId: String? = nil
    var presetId: String = "deepseek"
    var name: String = ""
    var apiFormat: String = LlmApiFormat.openaiCompletions.rawValue
    var authHeaderMode: String = LlmAuthHeaderMode.bearer.rawValue
    var baseUrl: String = ""
    var apiKey: String = ""
    var clearApiKey: Bool = false
    var copyKeyFromProfileId: String? = nil
    var copiedFromProfileName: String? = nil
    var hasExistingApiKey: Bool = false
    var defaultModel: String = ""
    var suggestedModels: [String] = []
    var docsHint: String? = nil
    var envVarHint: String? = nil

    var isEditingExisting: Bool {
        editingProfileId != nil
    }

    var canSave: Bool {
        !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !defaultModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var canTest: Bool {
        !baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !defaultModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

private enum LlmSaveOrigin {
    case assignment
    case providerList
}

struct LlmSettingsView: View {
    let store: PulseStore
    var showPageHeader: Bool = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // 场景模型分配草稿态
    @State private var draftDiagnosisProfileId: String = ""
    @State private var draftDiagnosisModel: String = ""
    @State private var draftDiagnosisApiFormat: String? = nil
    @State private var shareAssetReviewWithDiagnosis: Bool = true
    @State private var draftAssetReviewProfileId: String = ""
    @State private var draftAssetReviewModel: String = ""
    @State private var draftAssetReviewApiFormat: String? = nil
    @State private var hasSyncedInitialSnapshot: Bool = false

    // 渠道展开与表单态
    @State private var expandedProfileIds: Set<String> = []
    @State private var confirmingDeleteProfileId: String? = nil
    @State private var isEditorOpen: Bool = false
    @State private var isAdvancedProtocolExpanded: Bool = false
    @State private var editorDraft: LlmProfileEditorDraft = LlmProfileEditorDraft()
    @State private var revealApiKeyInEditor: Bool = false
    @State private var closeEditorOnNextSaveSuccess: Bool = false
    @State private var lastSaveOrigin: LlmSaveOrigin = .assignment

    private var snapshot: LlmConfigSnapshot? {
        store.llmConfig
    }

    private var profiles: [LlmProviderProfileView] {
        snapshot?.profiles ?? []
    }

    private var autoDiscoveredProfiles: [LlmProviderProfileView] {
        profiles.filter { $0.isAutoDiscovered || $0.readOnly }
    }

    private var customProfiles: [LlmProviderProfileView] {
        profiles.filter { !$0.isAutoDiscovered && !$0.readOnly }
    }

    private var presets: [LlmProviderPresetSpec] {
        let serverPresets = snapshot?.presets ?? []
        return serverPresets.isEmpty ? Self.fallbackPresets : serverPresets
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showPageHeader {
                SettingsPageHeader(
                    title: "外部模型配置",
                    subtitle: "自动发现本机已登录模型渠道，为「灵动岛异常解读」与「经验复核」独立指定模型，或接入外部与本地模型。灵动岛异常解读仅在点击灵动岛任务卡左侧 AI 图标时触发，不点不调用不花钱。"
                )
            }

            externalModelAndRoleSection
                .settingsTourAnchor(.llmAssignment)

            providerManagementSection
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onAppear {
            syncDraftsFromSnapshot(force: true)
            if store.isConnected {
                store.refreshLlmConfig()
            }
        }
        .onChange(of: store.llmConfig) { _, newValue in
            guard newValue != nil else { return }
            syncDraftsFromSnapshot(force: !hasSyncedInitialSnapshot || !hasAssignmentChanges)
            hasSyncedInitialSnapshot = true
        }
        .onChange(of: store.lastLlmSaveFeedback?.ok) { _, ok in
            guard ok == true else { return }
            syncDraftsFromSnapshot(force: true)
            if closeEditorOnNextSaveSuccess {
                closeEditorOnNextSaveSuccess = false
                isEditorOpen = false
                revealApiKeyInEditor = false
            }
        }
    }

    // MARK: - 1. 外部模型与场景分配

    private var externalModelAndRoleSection: some View {
        let isEnabled = snapshot?.enabled ?? false

        let diagnosisProfile = profile(forId: draftDiagnosisProfileId)
        let diagnosisResolvedFormat = resolvedApiFormat(
            explicit: draftDiagnosisApiFormat,
            modelId: draftDiagnosisModel,
            profile: diagnosisProfile
        )

        let assetProfile = profile(forId: draftAssetReviewProfileId)
        let assetResolvedFormat = resolvedApiFormat(
            explicit: draftAssetReviewApiFormat,
            modelId: draftAssetReviewModel,
            profile: assetProfile
        )

        let masterTitle = "启用外部模型（灵动岛异常解读与 AI 复核）"
        let masterDescription = "开启后按下方场景分配调用外部或本地模型；关闭时仅运行本地 0-Token 规则引擎。"

        return VigilSettingsSection("外部模型与场景分配", isFirst: true) {
            // Row 1：总控行（右侧仅保留开关）
            VigilSettingsRow(
                title: masterTitle,
                description: masterDescription
            ) {
                VigilAnimatedToggle(
                    isOn: isEnabled,
                    accessibilityTitle: masterTitle,
                    isDisabled: !store.isConnected || store.isLlmConfigSaving
                ) { nextValue in
                    lastSaveOrigin = .assignment
                    store.saveLlmConfig(["enabled": nextValue])
                }
            } footer: {
                if !isEnabled {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(PulsePalette.amber)
                            .frame(width: 5.5, height: 5.5)
                        Text("已暂停 · 当前仅运行本地 0-Token 规则引擎")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 2)
                }
            }

            if snapshot == nil {
                VigilSettingsDivider()
                connectionPendingRow
            }

            if let feedback = store.lastLlmSaveFeedback,
               !feedback.message.isEmpty,
               lastSaveOrigin == .assignment {
                VigilSettingsDivider()
                saveFeedbackBanner(ok: feedback.ok, message: feedback.message)
            }

            VigilSettingsDivider()

            // Row 2：灵动岛异常解读（行内分配 + 实时测试）
            roleAssignmentBlock(
                title: "灵动岛异常解读",
                description: "点击灵动岛任务卡左侧 AI 图标时触发，不点不调用不花钱；用于生成卡死诊断、异常归因与高光叙事，建议选用低延迟模型。",
                testTargetKey: "diagnosis",
                profileId: $draftDiagnosisProfileId,
                modelId: $draftDiagnosisModel,
                apiFormat: $draftDiagnosisApiFormat,
                resolvedFormat: diagnosisResolvedFormat,
                selectedProfile: diagnosisProfile,
                fallbackActive: snapshot?.activeDiagnosis
            )

            VigilSettingsDivider()

            // Row 3：经验沉淀 · AI 复核与改写
            VigilSettingsRow(
                title: "经验沉淀 · AI 复核与改写",
                description: shareAssetReviewWithDiagnosis
                    ? "与灵动岛异常解读共用：当前沿用 \(sharedDiagnosisSummary(diagnosisProfile: diagnosisProfile))"
                    : "独立指定用于单卡 AI 复核与改写的推理模型"
            ) {
                VigilAnimatedToggle(
                    isOn: shareAssetReviewWithDiagnosis,
                    accessibilityTitle: "与灵动岛异常解读共用同一模型",
                    isDisabled: !store.isConnected || store.isLlmConfigSaving
                ) { nextValue in
                    shareAssetReviewWithDiagnosis = nextValue
                    if !nextValue && draftAssetReviewProfileId.isEmpty {
                        if let first = profile(forId: draftDiagnosisProfileId) ?? profiles.first {
                            draftAssetReviewProfileId = first.id
                            draftAssetReviewModel = first.defaultModel
                            draftAssetReviewApiFormat = first.apiFormat
                        }
                    }
                    applyRoleAssignmentsIfValid()
                }
            }

            if !shareAssetReviewWithDiagnosis {
                VigilSettingsDivider()
                roleAssignmentBlock(
                    title: "独立指定 AI 复核模型",
                    description: "仅影响经验沉淀卡片的「AI 复核」与「追问改写」，可独立切换为强推理模型。",
                    testTargetKey: "asset_review",
                    profileId: $draftAssetReviewProfileId,
                    modelId: $draftAssetReviewModel,
                    apiFormat: $draftAssetReviewApiFormat,
                    resolvedFormat: assetResolvedFormat,
                    selectedProfile: assetProfile,
                    fallbackActive: snapshot?.activeAssetReview
                )
            }

            if hasAssignmentChanges {
                VigilSettingsDivider()
                unsavedAssignmentBar
            }

            if let usage = store.llmUsage, usage.remoteCalls > 0 {
                VigilSettingsDivider()
                usageSummaryFooter(usage)
            }
        }
    }

    @ViewBuilder
    private var connectionPendingRow: some View {
        if !store.isConnected {
            HStack(spacing: 10) {
                Image(systemName: "bolt.slash")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(PulsePalette.amber)
                Text("尚未连接 Vigil 守护进程，连接后将自动读取本机发现的模型渠道与生效配置。")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        } else {
            HStack(spacing: 10) {
                ProgressView()
                    .controlSize(.small)
                Text("正在扫描本机已登录的模型渠道与本地配置…")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
    }

    private func roleAssignmentBlock(
        title: String,
        description: String,
        testTargetKey: String,
        profileId: Binding<String>,
        modelId: Binding<String>,
        apiFormat: Binding<String?>,
        resolvedFormat: String,
        selectedProfile: LlmProviderProfileView?,
        fallbackActive: LlmActiveRoleView?
    ) -> some View {
        let trimmedModel = modelId.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let testProfileId = !profileId.wrappedValue.isEmpty
            ? profileId.wrappedValue
            : (fallbackActive?.profileId ?? "")
        let testModel = !trimmedModel.isEmpty
            ? trimmedModel
            : (fallbackActive?.model ?? "")
        let canTestRole = store.isConnected
            && !store.isLlmConfigTesting
            && !testProfileId.isEmpty
            && !testModel.isEmpty

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text(description)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                VigilActionButton(
                    title: isTesting(key: testTargetKey) ? "测试中…" : "测试连通",
                    icon: isTesting(key: testTargetKey) ? "hourglass" : "bolt.horizontal.circle",
                    tone: .neutral
                ) {
                    let testFormat = (!profileId.wrappedValue.isEmpty && !trimmedModel.isEmpty)
                        ? resolvedFormat
                        : (fallbackActive?.apiFormat ?? resolvedFormat)
                    store.testLlmConfig(
                        [
                            "profileId": testProfileId,
                            "model": testModel,
                            "apiFormat": testFormat,
                        ],
                        targetKey: testTargetKey
                    )
                }
                .disabled(!canTestRole)
                .opacity(canTestRole ? 1.0 : 0.56)
                .layoutPriority(1)
            }

            // 紧凑 2 行控件区：1. 全宽渠道 Menu；2. 全宽模型 ID TextField + 紧凑挑选 Menu
            VStack(alignment: .leading, spacing: 8) {
                Menu {
                    if profiles.isEmpty {
                        Text("暂无可用渠道")
                    } else {
                        ForEach(profiles) { item in
                            Button {
                                profileId.wrappedValue = item.id
                                modelId.wrappedValue = item.defaultModel
                                let matchingOption = item.models.first { $0.id == item.defaultModel }
                                apiFormat.wrappedValue = matchingOption?.apiFormat ?? item.apiFormat
                                applyRoleAssignmentsIfValid()
                            } label: {
                                Text("\(item.name) (\(item.sourceBadgeLabel))")
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text(
                            selectedProfile.map { "\($0.name) · \($0.sourceBadgeLabel)" }
                                ?? (profileId.wrappedValue.isEmpty ? "选择模型渠道" : profileId.wrappedValue)
                        )
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)
                        .truncationMode(.tail)

                        Spacer(minLength: 4)

                        Image(systemName: "chevron.up.chevron.down")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(minWidth: 0, maxWidth: .infinity)
                    .background(inputFieldBackground)
                }
                .menuStyle(.borderlessButton)
                .focusable(false)
                .focusEffectDisabled()

                HStack(spacing: 8) {
                    TextField("输入或选择模型 ID，如 deepseek-chat", text: modelId)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(minWidth: 0, maxWidth: .infinity)
                        .background(inputFieldBackground)
                        .onChange(of: modelId.wrappedValue) { _, newModel in
                            if let match = selectedProfile?.models.first(where: { $0.id == newModel }) {
                                apiFormat.wrappedValue = match.apiFormat ?? selectedProfile?.apiFormat
                            } else {
                                apiFormat.wrappedValue = selectedProfile?.apiFormat
                            }
                        }
                        .onSubmit {
                            applyRoleAssignmentsIfValid()
                        }

                    if let options = selectedProfile?.models, !options.isEmpty {
                        Menu {
                            ForEach(options) { option in
                                Button {
                                    modelId.wrappedValue = option.id
                                    apiFormat.wrappedValue = option.apiFormat ?? selectedProfile?.apiFormat
                                    applyRoleAssignmentsIfValid()
                                } label: {
                                    let fmtLabel = LlmApiFormat.shortBadge(
                                        for: option.apiFormat ?? selectedProfile?.apiFormat ?? LlmApiFormat.openaiCompletions.rawValue
                                    )
                                    Text("\(option.displayName) [\(fmtLabel)]")
                                }
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "list.bullet")
                                    .font(VigilSettingsTypography.captionStrong)
                                Text("挑选 (\(options.count))")
                                    .font(VigilSettingsTypography.control)
                                    .monospacedDigit()
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(inputFieldBackground)
                        }
                        .menuStyle(.borderlessButton)
                        .fixedSize(horizontal: true, vertical: false)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            // 零胶囊单行状态元数据
            roleMetadataLine(
                resolvedFormat: resolvedFormat,
                selectedProfile: selectedProfile,
                fallbackActive: fallbackActive
            )

            if store.testingLlmTargetKey == testTargetKey {
                inlineTestStatusView(targetKey: testTargetKey)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }

    @ViewBuilder
    private func roleMetadataLine(
        resolvedFormat: String,
        selectedProfile: LlmProviderProfileView?,
        fallbackActive: LlmActiveRoleView?
    ) -> some View {
        let baseUrl = selectedProfile?.baseUrl ?? fallbackActive?.baseUrl ?? ""
        let rawSource = selectedProfile?.source ?? fallbackActive?.source ?? ""
        let rawSourceDetail = selectedProfile?.sourceDetail ?? fallbackActive?.sourceDetail ?? ""
        let friendlySource = sourceDisplayLabel(rawSource)
        let sourceText = friendlySource.isEmpty ? rawSourceDetail : friendlySource
        let hasApiKey = selectedProfile?.hasApiKey ?? fallbackActive?.hasApiKey ?? false
        let maskedApiKey = selectedProfile?.maskedApiKey ?? fallbackActive?.maskedApiKey

        if baseUrl.isEmpty && sourceText.isEmpty {
            Text("尚未匹配到可用模型渠道，请刷新或添加外部模型")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .truncationMode(.tail)
        } else {
            let prefixParts = [
                LlmApiFormat.shortBadge(for: resolvedFormat),
                baseUrl,
                sourceText,
            ].filter { !$0.isEmpty }

            HStack(spacing: 4) {
                Text(prefixParts.joined(separator: " · "))
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(minWidth: 0, alignment: .leading)
                    .help(rawSourceDetail.isEmpty ? baseUrl : "配置来源：\(rawSourceDetail)")

                Text("·")
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.regexText)
                    .fixedSize(horizontal: true, vertical: false)

                keyInlineText(hasApiKey: hasApiKey, maskedApiKey: maskedApiKey)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private func sharedDiagnosisSummary(diagnosisProfile: LlmProviderProfileView?) -> String {
        let providerName = diagnosisProfile?.name
            ?? snapshot?.activeDiagnosis?.providerName
            ?? ""
        let model = draftDiagnosisModel.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedModel = model.isEmpty ? (snapshot?.activeDiagnosis?.model ?? "") : model
        if !providerName.isEmpty && !resolvedModel.isEmpty {
            return "\(providerName) · \(resolvedModel)"
        }
        if !resolvedModel.isEmpty {
            return resolvedModel
        }
        return "当前灵动岛异常解读模型"
    }

    private var unsavedAssignmentBar: some View {
        let canApply = canApplyRoleAssignments

        return HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(PulsePalette.amber)
                Text("有未保存修改：点击「保存并生效」或按回车后才会应用")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(PulsePalette.warn)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VigilActionButton(title: "还原", tone: .neutral, compact: true) {
                syncDraftsFromSnapshot(force: true)
            }
            .disabled(store.isLlmConfigSaving)

            VigilActionButton(
                title: store.isLlmConfigSaving ? "保存中…" : "保存并生效",
                icon: store.isLlmConfigSaving ? "hourglass" : "checkmark.circle",
                tone: isEditorOpen ? .accent : .primary,
                compact: true
            ) {
                applyRoleAssignments()
            }
            .disabled(!canApply)
            .opacity(canApply ? 1.0 : 0.60)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
        .background(PulsePalette.amber.opacity(0.11))
        .overlay(
            Rectangle()
                .fill(PulsePalette.amber.opacity(0.32))
                .frame(height: 1),
            alignment: .top
        )
    }

    private func saveFeedbackBanner(ok: Bool, message: String) -> some View {
        let displayMessage = (ok && message == "模型配置已保存")
            ? "模型配置已保存并立即生效"
            : message

        return HStack(spacing: 8) {
            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .font(VigilSettingsTypography.controlStrong)

            Text(displayMessage)
                .font(VigilSettingsTypography.control)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)

            Button {
                store.clearLlmFeedback()
            } label: {
                Image(systemName: "xmark")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(Color.white.opacity(0.56))
                    .padding(4)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
        }
        .foregroundStyle(ok ? PulsePalette.emerald : PulsePalette.coral)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background((ok ? PulsePalette.emerald : PulsePalette.coral).opacity(0.08))
    }

    private func usageSummaryFooter(_ usage: LlmUsageSummary) -> some View {
        let hitRateText = usage.promptCacheHitRate.map { "\($0)%" } ?? "—"
        let totalTokenText = formatCompactCount(usage.totalTokens)
        let localHitSuffix = usage.localCacheHits > 0 ? " · 本地命中 \(usage.localCacheHits) 次" : ""

        return HStack(spacing: 8) {
            Text("累计调用 \(usage.remoteCalls) 次 · 缓存命中率 \(hitRateText) · 总 Token \(totalTokenText)\(localHitSuffix)")
                .font(VigilSettingsTypography.code)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    // MARK: - 2. 模型渠道 & 内嵌添加/编辑表单

    private var providerManagementSection: some View {
        VigilSettingsSection("模型渠道") {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("自动发现 \(autoDiscoveredProfiles.count) 个本机渠道 · 自定义 \(customProfiles.count) 个")
                        .font(VigilSettingsTypography.rowTitle)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 5) {
                        Text("自动扫描本机已登录 AI 工具与环境变量，也支持手动添加外部模型。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)

                        Image(systemName: "info.circle")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .help("自动读取 ~/.pi/agent/models.json、Claude Code、Codex、CC Switch 与环境变量；自定义渠道保存在 ~/.vigil/models.json。")
                    }
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    VigilActionButton(
                        title: "刷新",
                        icon: "arrow.clockwise",
                        tone: .neutral
                    ) {
                        store.refreshLlmConfig()
                    }
                    .disabled(!store.isConnected || store.isLlmConfigSaving)
                    .opacity((!store.isConnected || store.isLlmConfigSaving) ? 0.60 : 1.0)

                    VigilActionButton(
                        title: (isEditorOpen && !editorDraft.isEditingExisting) ? "收起表单" : "添加外部模型",
                        icon: (isEditorOpen && !editorDraft.isEditingExisting) ? "chevron.up" : "plus",
                        tone: .accent
                    ) {
                        if isEditorOpen && !editorDraft.isEditingExisting {
                            isEditorOpen = false
                            isAdvancedProtocolExpanded = false
                        } else {
                            openNewProfileEditor()
                        }
                    }
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)

            if let feedback = store.lastLlmSaveFeedback,
               !feedback.message.isEmpty,
               lastSaveOrigin == .providerList {
                VigilSettingsDivider()
                saveFeedbackBanner(ok: feedback.ok, message: feedback.message)
            }

            if isEditorOpen {
                VigilSettingsDivider()
                profileEditorForm
            }

            VigilSettingsDivider()
            subSectionHeader(
                title: "本机自动发现",
                count: autoDiscoveredProfiles.count
            )

            if autoDiscoveredProfiles.isEmpty {
                emptyListRow("暂未在本机发现已登录渠道，可点击上方「添加外部模型」或「刷新」。")
            } else {
                ForEach(autoDiscoveredProfiles) { profile in
                    VigilSettingsDivider()
                    profileRow(profile, isCustom: false)
                }
            }

            VigilSettingsDivider()
            subSectionHeader(
                title: "自定义外部渠道",
                count: customProfiles.count
            )

            if customProfiles.isEmpty {
                emptyListRow("尚未添加自定义外部渠道，点击右上角「添加外部模型」即可按 DeepSeek / Anthropic / OpenAI / Ollama 预设一键接入。")
            } else {
                ForEach(customProfiles) { profile in
                    VigilSettingsDivider()
                    profileRow(profile, isCustom: true)
                }
            }
        }
    }

    private func subSectionHeader(title: String, count: Int) -> some View {
        HStack {
            Text("\(title) · \(count)")
                .font(VigilSettingsTypography.subsectionTitle)
                .tracking(0.3)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.subsectionTitle)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 9)
        .background(Color.white.opacity(0.02))
    }

    private func emptyListRow(_ text: String) -> some View {
        Text(text)
            .font(VigilSettingsTypography.body)
            .foregroundStyle(VigilSettingsTheme.rowDescription)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
    }

    private func profileRow(_ profile: LlmProviderProfileView, isCustom: Bool) -> some View {
        let isExpanded = expandedProfileIds.contains(profile.id)
        let targetKey = "profile:\(profile.id)"
        let isDiagnosis = snapshot?.activeDiagnosis?.profileId == profile.id
        let isConfirmingDelete = isCustom && confirmingDeleteProfileId == profile.id

        return VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 12) {
                // 左列：2 行克制排印
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(profile.name)
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Text("· \(profile.sourceBadgeLabel)")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        if isDiagnosis {
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(PulsePalette.emerald)
                                    .frame(width: 5.5, height: 5.5)
                                Text("灵动岛异常解读")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(PulsePalette.emerald.opacity(0.92))
                            }
                            .fixedSize(horizontal: true, vertical: false)
                        }
                    }

                    HStack(spacing: 4) {
                        Text("\(LlmApiFormat.shortBadge(for: profile.apiFormat)) · \(profile.baseUrl)")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(minWidth: 0, alignment: .leading)

                        Text("·")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.regexText)
                            .fixedSize(horizontal: true, vertical: false)

                        keyInlineText(
                            hasApiKey: profile.hasApiKey,
                            maskedApiKey: profile.maskedApiKey
                        )
                        .fixedSize(horizontal: true, vertical: false)

                        if profile.models.count > 1 {
                            Text("·")
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(VigilSettingsTheme.regexText)
                                .fixedSize(horizontal: true, vertical: false)

                            VigilDisclosureLink(
                                title: "\(profile.models.count) 个模型",
                                isExpanded: isExpanded
                            ) {
                                if isExpanded {
                                    expandedProfileIds.remove(profile.id)
                                } else {
                                    expandedProfileIds.insert(profile.id)
                                }
                            }
                            .monospacedDigit()
                        }
                    }
                }
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                // 右列：严格 ≤ 2 个轻量控件，总宽 ≤ 140pt
                HStack(spacing: 6) {
                    if isCustom {
                        VigilActionButton(
                            title: isTesting(key: targetKey) ? "测试中…" : "测试",
                            tone: .neutral
                        ) {
                            store.testLlmConfig(["profileId": profile.id], targetKey: targetKey)
                        }
                        .disabled(!store.isConnected || store.isLlmConfigTesting)
                        .opacity((!store.isConnected || store.isLlmConfigTesting) ? 0.56 : 1.0)

                        compactMoreMenuButton {
                            Button("编辑") {
                                openEditEditor(for: profile)
                            }
                            Button("设为灵动岛异常解读") {
                                setAsDiagnosis(profile: profile)
                            }
                            .disabled(!store.isConnected || store.isLlmConfigSaving)

                            Button("设为经验复核模型") {
                                setAsAssetReview(profile: profile)
                            }
                            .disabled(!store.isConnected || store.isLlmConfigSaving)

                            Divider()

                            Button("删除渠道", role: .destructive) {
                                confirmingDeleteProfileId = profile.id
                            }
                        }
                    } else {
                        if isDiagnosis {
                            VigilActionButton(
                                title: isTesting(key: targetKey) ? "测试中…" : "测试",
                                tone: .neutral
                            ) {
                                store.testLlmConfig(["profileId": profile.id], targetKey: targetKey)
                            }
                            .disabled(!store.isConnected || store.isLlmConfigTesting)
                            .opacity((!store.isConnected || store.isLlmConfigTesting) ? 0.56 : 1.0)
                        } else {
                            VigilActionButton(
                                title: "设为灵动岛异常解读",
                                tone: .neutral
                            ) {
                                setAsDiagnosis(profile: profile)
                            }
                            .disabled(!store.isConnected || store.isLlmConfigSaving)
                            .opacity((!store.isConnected || store.isLlmConfigSaving) ? 0.56 : 1.0)
                        }

                        compactMoreMenuButton {
                            Button("测试连通") {
                                store.testLlmConfig(["profileId": profile.id], targetKey: targetKey)
                            }
                            .disabled(!store.isConnected || store.isLlmConfigTesting)

                            Button("设为经验复核模型") {
                                setAsAssetReview(profile: profile)
                            }
                            .disabled(!store.isConnected || store.isLlmConfigSaving)

                            Button("复制为自定义渠道") {
                                openCopyEditor(from: profile)
                            }
                        }
                    }
                }
                .layoutPriority(1)
            }

            if isConfirmingDelete {
                HStack(spacing: 8) {
                    Text("确认删除「\(profile.name)」？")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(PulsePalette.coral)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Spacer(minLength: 4)

                    VigilActionButton(title: "取消", tone: .neutral) {
                        confirmingDeleteProfileId = nil
                    }
                    VigilActionButton(title: "确认删除", tone: .destructive) {
                        confirmingDeleteProfileId = nil
                        lastSaveOrigin = .providerList
                        store.saveLlmConfig(["deleteProfileId": profile.id])
                    }
                    .disabled(!store.isConnected || store.isLlmConfigSaving)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(PulsePalette.coral.opacity(0.08))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(PulsePalette.coral.opacity(0.24), lineWidth: 1)
                        )
                )
            }

            if isExpanded {
                modelListPreview(for: profile)
            }

            if store.testingLlmTargetKey == targetKey {
                inlineTestStatusView(targetKey: targetKey)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func compactMoreMenuButton<Content: View>(@ViewBuilder items: () -> Content) -> some View {
        Menu {
            items()
        } label: {
            Image(systemName: "ellipsis")
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(Color.white.opacity(0.78))
                .frame(width: 28, height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(0.06))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(Color.white.opacity(0.11), lineWidth: 1)
                        )
                )
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: 28, height: 26)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func modelListPreview(for profile: LlmProviderProfileView) -> some View {
        let items: [LlmModelOption] = profile.models.isEmpty
            ? [LlmModelOption(id: profile.defaultModel, name: nil, apiFormat: profile.apiFormat)]
            : profile.models

        return VStack(alignment: .leading, spacing: 5) {
            ForEach(items) { model in
                let effectiveFormat = model.apiFormat ?? profile.apiFormat
                let isCurrentModel = snapshot?.activeDiagnosis?.profileId == profile.id
                    && snapshot?.activeDiagnosis?.model == model.id

                Button {
                    setAsDiagnosis(profile: profile, modelId: model.id)
                } label: {
                    HStack(spacing: 8) {
                        if isCurrentModel {
                            Circle()
                                .fill(PulsePalette.emerald)
                                .frame(width: 5, height: 5)
                        }

                        Text(model.id)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(isCurrentModel ? VigilSettingsTheme.cardTitle : VigilSettingsTheme.rowTitleMuted)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        if let name = model.name, !name.isEmpty, name != model.id {
                            Text(name)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }

                        Spacer(minLength: 4)

                        Text(LlmApiFormat.shortBadge(for: effectiveFormat))
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(VigilSettingsTheme.codeSurface)
                    )
                }
                .buttonStyle(.plain)
                .disabled(!store.isConnected || store.isLlmConfigSaving)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
        .padding(.top, 2)
    }

    // MARK: - 3. 内嵌添加 / 编辑外部模型表单

    private var profileEditorForm: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Text(editorDraft.isEditingExisting ? "编辑外部模型渠道" : "添加外部模型渠道")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                if let copiedName = editorDraft.copiedFromProfileName, !editorDraft.isEditingExisting {
                    Text("继承自 \(copiedName)")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer(minLength: 0)
            }

            // 厂商预设快选轻芯片
            VStack(alignment: .leading, spacing: 6) {
                Text("厂商预设快选")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(presets) { preset in
                            let isSelected = editorDraft.presetId == preset.id
                            Button {
                                applyPreset(preset)
                            } label: {
                                Text(preset.label)
                                    .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(
                                        isSelected ? VigilSettingsTheme.cardTitle : VigilSettingsTheme.rowDescription
                                    )
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(Color.white.opacity(isSelected ? 0.12 : 0.04))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                    .stroke(
                                                        Color.white.opacity(isSelected ? 0.24 : 0.08),
                                                        lineWidth: 1
                                                    )
                                            )
                                    )
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                        }
                    }
                    .padding(.vertical, 1)
                }
            }

            // 表单字段区（主表单精简为名称 / Base URL / API Key / 默认模型，底层协议收入折叠区）
            VStack(alignment: .leading, spacing: 10) {
                formFieldRow(label: "渠道名称") {
                    TextField("例如：DeepSeek 主力", text: $editorDraft.name)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(inputFieldBackground)
                }

                formFieldRow(label: "Base URL") {
                    TextField("https://api.deepseek.com/v1", text: $editorDraft.baseUrl)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(inputFieldBackground)
                }

                formFieldRow(label: "API Key") {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Group {
                                if revealApiKeyInEditor {
                                    TextField(apiKeyFieldPrompt, text: $editorDraft.apiKey)
                                } else {
                                    SecureField(apiKeyFieldPrompt, text: $editorDraft.apiKey)
                                }
                            }
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(inputFieldBackground)

                            Button {
                                revealApiKeyInEditor.toggle()
                            } label: {
                                Image(systemName: revealApiKeyInEditor ? "eye.slash" : "eye")
                                    .font(VigilSettingsTypography.control)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 28, height: 28)
                                    .background(inputFieldBackground)
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                        }

                        if let copiedName = editorDraft.copiedFromProfileName,
                           editorDraft.copyKeyFromProfileId != nil,
                           editorDraft.apiKey.isEmpty {
                            HStack(spacing: 8) {
                                Text("将自动继承「\(copiedName)」已存密钥（输入新密钥可覆盖）")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .fixedSize(horizontal: false, vertical: true)
                                Button("取消继承") {
                                    editorDraft.copyKeyFromProfileId = nil
                                    editorDraft.copiedFromProfileName = nil
                                }
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                            }
                        } else if editorDraft.isEditingExisting && editorDraft.hasExistingApiKey && editorDraft.apiKey.isEmpty {
                            HStack(spacing: 10) {
                                Text(editorDraft.clearApiKey ? "保存后将清空已存密钥" : "已安全存储密钥，留空则继续保留现有密钥")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(editorDraft.clearApiKey ? PulsePalette.coral : VigilSettingsTheme.rowDescription)
                                    .fixedSize(horizontal: false, vertical: true)

                                Button(editorDraft.clearApiKey ? "撤销清空" : "清空密钥") {
                                    editorDraft.clearApiKey.toggle()
                                }
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(editorDraft.clearApiKey ? PulsePalette.sky : PulsePalette.coral)
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                            }
                        }
                    }
                }

                formFieldRow(label: "默认模型 ID") {
                    VStack(alignment: .leading, spacing: 6) {
                        TextField("例如：deepseek-chat", text: $editorDraft.defaultModel)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(inputFieldBackground)

                        if !editorDraft.suggestedModels.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(editorDraft.suggestedModels, id: \.self) { model in
                                        let isPicked = editorDraft.defaultModel == model
                                        Button {
                                            editorDraft.defaultModel = model
                                        } label: {
                                            Text(model)
                                                .font(VigilSettingsTypography.code)
                                                .foregroundStyle(
                                                    isPicked ? VigilSettingsTheme.cardTitle : VigilSettingsTheme.rowDescription
                                                )
                                                .lineLimit(1)
                                                .fixedSize(horizontal: true, vertical: false)
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 4)
                                                .background(
                                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                        .fill(Color.white.opacity(isPicked ? 0.11 : 0.04))
                                                        .overlay(
                                                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                                .stroke(
                                                                    Color.white.opacity(isPicked ? 0.22 : 0.08),
                                                                    lineWidth: 1
                                                                )
                                                        )
                                                )
                                        }
                                        .buttonStyle(.plain)
                                        .focusable(false)
                                        .focusEffectDisabled()
                                    }
                                }
                            }
                        }
                    }
                }
                DisclosureGroup("高级协议设置（选填，已按服务商自动匹配）", isExpanded: $isAdvancedProtocolExpanded) {
                    VStack(alignment: .leading, spacing: 10) {
                        formFieldRow(label: "协议格式") {
                            VigilSegmentedPicker(
                                options: LlmApiFormat.allCases.map(\.rawValue),
                                selection: editorDraft.apiFormat,
                                titleForOption: { LlmApiFormat.shortBadge(for: $0) }
                            ) { nextFormat in
                                editorDraft.apiFormat = nextFormat
                                if nextFormat == LlmApiFormat.anthropicMessages.rawValue
                                    && editorDraft.authHeaderMode == LlmAuthHeaderMode.bearer.rawValue {
                                    editorDraft.authHeaderMode = LlmAuthHeaderMode.xApiKey.rawValue
                                }
                            }
                        }

                        formFieldRow(label: "鉴权方式") {
                            VigilSegmentedPicker(
                                options: LlmAuthHeaderMode.allCases.map(\.rawValue),
                                selection: editorDraft.authHeaderMode,
                                titleForOption: { LlmAuthHeaderMode.displayLabel(for: $0) }
                            ) { nextMode in
                                editorDraft.authHeaderMode = nextMode
                            }
                        }

                        if editorDraft.docsHint != nil || editorDraft.envVarHint != nil {
                            let parts = [editorDraft.docsHint, editorDraft.envVarHint.map { "环境变量：\($0)" }]
                                .compactMap { $0 }
                                .filter { !$0.isEmpty }
                            if !parts.isEmpty {
                                Text(parts.joined(separator: "  ·  "))
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(.top, 10)
                }
                .font(VigilSettingsTypography.control)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .tint(VigilSettingsTheme.rowDescription)
                .padding(.top, 2)
            }

            if store.testingLlmTargetKey == "form_draft" {
                inlineTestStatusView(targetKey: "form_draft")
            }

            // 表单操作栏
            HStack(spacing: 10) {
                VigilActionButton(
                    title: isTesting(key: "form_draft") ? "测试中…" : "测试连通性",
                    icon: isTesting(key: "form_draft") ? "hourglass" : "antenna.radiowaves.left.and.right",
                    tone: .neutral
                ) {
                    testFormDraft()
                }
                .disabled(!store.isConnected || store.isLlmConfigTesting || !editorDraft.canTest)
                .opacity((!store.isConnected || store.isLlmConfigTesting || !editorDraft.canTest) ? 0.58 : 1.0)

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    isEditorOpen = false
                    isAdvancedProtocolExpanded = false
                    revealApiKeyInEditor = false
                    closeEditorOnNextSaveSuccess = false
                }

                VigilActionButton(
                    title: store.isLlmConfigSaving ? "保存中…" : "保存并热生效",
                    icon: store.isLlmConfigSaving ? "hourglass" : "checkmark.circle.fill",
                    tone: .primary
                ) {
                    saveFormDraft()
                }
                .disabled(!store.isConnected || store.isLlmConfigSaving || !editorDraft.canSave)
                .opacity((!store.isConnected || store.isLlmConfigSaving || !editorDraft.canSave) ? 0.58 : 1.0)
            }
        }
        .padding(16)
        .background(Color.black.opacity(0.18))
    }

    private func formFieldRow<Content: View>(
        label: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(label)
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .frame(width: 96, alignment: .leading)
                .padding(.top, 6)

            content()
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: - 共用小组件与样式

    private var inputFieldBackground: some View {
        RoundedRectangle(cornerRadius: 7, style: .continuous)
            .fill(Color.black.opacity(0.36))
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(Color.white.opacity(0.10), lineWidth: 1)
            )
    }

    @ViewBuilder
    private func keyInlineText(hasApiKey: Bool, maskedApiKey: String?, font: Font = VigilSettingsTypography.code) -> some View {
        if let masked = maskedApiKey, !masked.isEmpty {
            Text(masked)
                .font(font)
                .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                .lineLimit(1)
        } else if hasApiKey {
            Text("已配密钥")
                .font(font)
                .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                .lineLimit(1)
        } else {
            Text("无密钥")
                .font(font)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
        }
    }

    @ViewBuilder
    private func inlineTestStatusView(targetKey: String) -> some View {
        if store.isLlmConfigTesting && store.testingLlmTargetKey == targetKey {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text("正在发送最小探测请求验证连通性…")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(Color.white.opacity(0.04))
            )
        } else if let result = store.lastLlmTestResult, store.testingLlmTargetKey == targetKey {
            let tint = result.ok ? PulsePalette.emerald : PulsePalette.coral
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: result.ok ? "checkmark.circle.fill" : "xmark.octagon.fill")
                        .font(VigilSettingsTypography.controlStrong)

                    if result.ok {
                        let preview = result.replyPreview?.trimmingCharacters(in: .whitespacesAndNewlines)
                        let suffix = (preview?.isEmpty == false) ? " · \(preview!)" : ""
                        Text("连通成功 · \(result.latencyMs)ms\(suffix)")
                            .font(VigilSettingsTypography.controlStrong)
                            .monospacedDigit()
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        let statusPart = result.httpStatus.map { "HTTP \($0) · " } ?? ""
                        let errText = result.errorMessage ?? "请求未通过验证"
                        Text("连通失败 · \(result.latencyMs)ms · \(statusPart)\(errText)")
                            .font(VigilSettingsTypography.controlStrong)
                            .monospacedDigit()
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Spacer(minLength: 0)
                }
                .foregroundStyle(tint)

                if let endpoint = result.resolvedEndpoint, !endpoint.isEmpty {
                    Text(endpoint)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(tint.opacity(0.10))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(tint.opacity(0.26), lineWidth: 1)
                    )
            )
        }
    }

    // MARK: - 状态同步与动作逻辑

    private var hasAssignmentChanges: Bool {
        guard let snapshot else { return false }
        let currentDiag = snapshot.diagnosis ?? snapshot.activeDiagnosis.map {
            LlmRoleBinding(profileId: $0.profileId, model: $0.model, apiFormat: $0.apiFormat)
        }
        let diagProfileChanged = draftDiagnosisProfileId != (currentDiag?.profileId ?? "")
        let diagModelChanged = draftDiagnosisModel.trimmingCharacters(in: .whitespacesAndNewlines) != (currentDiag?.model ?? "")

        let currentShares = snapshot.assetReview == nil
        let shareChanged = shareAssetReviewWithDiagnosis != currentShares

        if shareAssetReviewWithDiagnosis {
            return diagProfileChanged || diagModelChanged || shareChanged
        }

        let currentReview = snapshot.assetReview
        let reviewProfileChanged = draftAssetReviewProfileId != (currentReview?.profileId ?? "")
        let reviewModelChanged = draftAssetReviewModel.trimmingCharacters(in: .whitespacesAndNewlines) != (currentReview?.model ?? "")
        return diagProfileChanged || diagModelChanged || shareChanged || reviewProfileChanged || reviewModelChanged
    }

    private func syncDraftsFromSnapshot(force: Bool) {
        guard force, let snapshot else { return }

        if let diagnosis = snapshot.diagnosis {
            draftDiagnosisProfileId = diagnosis.profileId
            draftDiagnosisModel = diagnosis.model
            draftDiagnosisApiFormat = diagnosis.apiFormat
        } else if let active = snapshot.activeDiagnosis {
            draftDiagnosisProfileId = active.profileId
            draftDiagnosisModel = active.model
            draftDiagnosisApiFormat = active.apiFormat
        } else if let first = snapshot.profiles.first {
            draftDiagnosisProfileId = first.id
            draftDiagnosisModel = first.defaultModel
            draftDiagnosisApiFormat = first.apiFormat
        }

        if let assetReview = snapshot.assetReview {
            shareAssetReviewWithDiagnosis = false
            draftAssetReviewProfileId = assetReview.profileId
            draftAssetReviewModel = assetReview.model
            draftAssetReviewApiFormat = assetReview.apiFormat
        } else {
            shareAssetReviewWithDiagnosis = true
            if draftAssetReviewProfileId.isEmpty {
                draftAssetReviewProfileId = draftDiagnosisProfileId
                draftAssetReviewModel = draftDiagnosisModel
                draftAssetReviewApiFormat = draftDiagnosisApiFormat
            }
        }
    }

    private var canApplyRoleAssignments: Bool {
        store.isConnected
            && !store.isLlmConfigSaving
            && !draftDiagnosisProfileId.isEmpty
            && !draftDiagnosisModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (shareAssetReviewWithDiagnosis
                || (!draftAssetReviewProfileId.isEmpty
                    && !draftAssetReviewModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    }

    private func applyRoleAssignmentsIfValid() {
        guard canApplyRoleAssignments else { return }
        applyRoleAssignments()
    }

    private func applyRoleAssignments() {
        let diagModel = draftDiagnosisModel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !draftDiagnosisProfileId.isEmpty, !diagModel.isEmpty else { return }

        var diagBinding: [String: Any] = [
            "profileId": draftDiagnosisProfileId,
            "model": diagModel,
        ]
        let resolvedDiagFmt = resolvedApiFormat(
            explicit: draftDiagnosisApiFormat,
            modelId: diagModel,
            profile: profile(forId: draftDiagnosisProfileId)
        )
        diagBinding["apiFormat"] = resolvedDiagFmt

        var payload: [String: Any] = [
            "diagnosis": diagBinding,
        ]

        if shareAssetReviewWithDiagnosis {
            payload["assetReview"] = NSNull()
        } else {
            let reviewModel = draftAssetReviewModel.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !draftAssetReviewProfileId.isEmpty, !reviewModel.isEmpty else { return }
            let resolvedReviewFmt = resolvedApiFormat(
                explicit: draftAssetReviewApiFormat,
                modelId: reviewModel,
                profile: profile(forId: draftAssetReviewProfileId)
            )
            payload["assetReview"] = [
                "profileId": draftAssetReviewProfileId,
                "model": reviewModel,
                "apiFormat": resolvedReviewFmt,
            ]
        }

        lastSaveOrigin = .assignment
        store.saveLlmConfig(payload)
    }

    private func setAsDiagnosis(profile: LlmProviderProfileView, modelId: String? = nil) {
        let chosenModel = (modelId?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap {
            $0.isEmpty ? nil : $0
        }
        let model = chosenModel
            ?? (profile.defaultModel.isEmpty ? (profile.models.first?.id ?? "") : profile.defaultModel)
        guard !model.isEmpty else { return }

        let fmt = resolvedApiFormat(explicit: nil, modelId: model, profile: profile)
        draftDiagnosisProfileId = profile.id
        draftDiagnosisModel = model
        draftDiagnosisApiFormat = fmt

        lastSaveOrigin = .providerList
        store.saveLlmConfig([
            "diagnosis": [
                "profileId": profile.id,
                "model": model,
                "apiFormat": fmt,
            ],
        ])
    }

    private func setAsAssetReview(profile: LlmProviderProfileView) {
        let model = profile.defaultModel.isEmpty
            ? (profile.models.first?.id ?? "")
            : profile.defaultModel
        guard !model.isEmpty else { return }

        let fmt = resolvedApiFormat(explicit: nil, modelId: model, profile: profile)
        shareAssetReviewWithDiagnosis = false
        draftAssetReviewProfileId = profile.id
        draftAssetReviewModel = model
        draftAssetReviewApiFormat = fmt

        lastSaveOrigin = .providerList
        store.saveLlmConfig([
            "assetReview": [
                "profileId": profile.id,
                "model": model,
                "apiFormat": fmt,
            ],
        ])
    }

    private func openNewProfileEditor() {
        revealApiKeyInEditor = false
        isAdvancedProtocolExpanded = false
        closeEditorOnNextSaveSuccess = false
        editorDraft = LlmProfileEditorDraft()
        if let firstPreset = presets.first {
            applyPreset(firstPreset)
        }
        isEditorOpen = true
    }

    private func openCopyEditor(from profile: LlmProviderProfileView) {
        revealApiKeyInEditor = false
        isAdvancedProtocolExpanded = false
        closeEditorOnNextSaveSuccess = false
        editorDraft = LlmProfileEditorDraft(
            editingProfileId: nil,
            presetId: profile.presetId ?? "custom",
            name: "\(profile.name) (自定义)",
            apiFormat: profile.apiFormat,
            authHeaderMode: profile.authHeaderMode,
            baseUrl: profile.baseUrl,
            apiKey: "",
            clearApiKey: false,
            copyKeyFromProfileId: profile.hasApiKey ? profile.id : nil,
            copiedFromProfileName: profile.hasApiKey ? profile.name : nil,
            hasExistingApiKey: false,
            defaultModel: profile.defaultModel,
            suggestedModels: profile.models.map(\.id)
        )
        isEditorOpen = true
    }

    private func openEditEditor(for profile: LlmProviderProfileView) {
        revealApiKeyInEditor = false
        isAdvancedProtocolExpanded = false
        closeEditorOnNextSaveSuccess = false
        let presetHint = presets.first { $0.id == profile.presetId }
        let suggested = !profile.models.isEmpty
            ? profile.models.map(\.id)
            : (presetHint?.suggestedModels ?? [])

        editorDraft = LlmProfileEditorDraft(
            editingProfileId: profile.id,
            presetId: profile.presetId ?? "custom",
            name: profile.name,
            apiFormat: profile.apiFormat,
            authHeaderMode: profile.authHeaderMode,
            baseUrl: profile.baseUrl,
            apiKey: "",
            clearApiKey: false,
            copyKeyFromProfileId: nil,
            copiedFromProfileName: nil,
            hasExistingApiKey: profile.hasApiKey,
            defaultModel: profile.defaultModel,
            suggestedModels: suggested,
            docsHint: presetHint?.docsHint,
            envVarHint: presetHint?.envVarHint
        )
        isEditorOpen = true
    }

    private func applyPreset(_ preset: LlmProviderPresetSpec) {
        let currentName = editorDraft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let matchesAnyPresetLabel = presets.contains { $0.label == currentName }
        editorDraft.presetId = preset.id
        if !editorDraft.isEditingExisting && (currentName.isEmpty || matchesAnyPresetLabel) {
            editorDraft.name = preset.label
        }
        editorDraft.apiFormat = preset.apiFormat
        editorDraft.authHeaderMode = preset.authHeaderMode
        if !preset.defaultBaseUrl.isEmpty {
            editorDraft.baseUrl = preset.defaultBaseUrl
        }
        if !preset.defaultModel.isEmpty {
            editorDraft.defaultModel = preset.defaultModel
        }
        editorDraft.suggestedModels = preset.suggestedModels
        editorDraft.docsHint = preset.docsHint
        editorDraft.envVarHint = preset.envVarHint
    }

    private func testFormDraft() {
        var target: [String: Any] = [
            "baseUrl": editorDraft.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            "model": editorDraft.defaultModel.trimmingCharacters(in: .whitespacesAndNewlines),
            "apiFormat": editorDraft.apiFormat,
            "authHeaderMode": editorDraft.authHeaderMode,
        ]
        let typedKey = editorDraft.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typedKey.isEmpty {
            target["apiKey"] = typedKey
        } else if let fallbackId = editorDraft.editingProfileId ?? editorDraft.copyKeyFromProfileId {
            target["fallbackProfileId"] = fallbackId
        }
        store.testLlmConfig(target, targetKey: "form_draft")
    }

    private func saveFormDraft() {
        let name = editorDraft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseUrl = editorDraft.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultModel = editorDraft.defaultModel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !baseUrl.isEmpty, !defaultModel.isEmpty else { return }

        var upsert: [String: Any] = [
            "name": name,
            "presetId": editorDraft.presetId,
            "apiFormat": editorDraft.apiFormat,
            "authHeaderMode": editorDraft.authHeaderMode,
            "baseUrl": baseUrl,
            "defaultModel": defaultModel,
        ]
        if let editingId = editorDraft.editingProfileId {
            upsert["id"] = editingId
        }
        let typedKey = editorDraft.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typedKey.isEmpty {
            upsert["apiKey"] = typedKey
        } else if editorDraft.clearApiKey {
            upsert["clearApiKey"] = true
        } else if let copyId = editorDraft.copyKeyFromProfileId {
            upsert["copyKeyFromProfileId"] = copyId
        }

        if !editorDraft.suggestedModels.isEmpty {
            var modelIds = editorDraft.suggestedModels
            if !modelIds.contains(defaultModel) {
                modelIds.insert(defaultModel, at: 0)
            }
            upsert["models"] = modelIds.map { ["id": $0] }
        }

        closeEditorOnNextSaveSuccess = true
        lastSaveOrigin = .providerList
        store.saveLlmConfig(["upsertProfile": upsert])
    }

    private var apiKeyFieldPrompt: String {
        if editorDraft.authHeaderMode == LlmAuthHeaderMode.none.rawValue {
            return "免鉴权模式可留空"
        }
        if editorDraft.isEditingExisting || editorDraft.copyKeyFromProfileId != nil {
            return "留空保持现有密钥"
        }
        return "输入 API Key…"
    }

    private func isTesting(key: String) -> Bool {
        store.isLlmConfigTesting && store.testingLlmTargetKey == key
    }

    private func profile(forId id: String) -> LlmProviderProfileView? {
        profiles.first { $0.id == id }
    }

    private func resolvedApiFormat(
        explicit: String?,
        modelId: String,
        profile: LlmProviderProfileView?
    ) -> String {
        if let match = profile?.models.first(where: { $0.id == modelId }),
           let matchFmt = match.apiFormat, !matchFmt.isEmpty {
            return matchFmt
        }
        if let explicit, !explicit.isEmpty {
            return explicit
        }
        return profile?.apiFormat ?? LlmApiFormat.openaiCompletions.rawValue
    }

    private func sourceDisplayLabel(_ source: String) -> String {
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

    private func formatCompactCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fK", Double(count) / 1_000.0)
        }
        return "\(count)"
    }

    private static let fallbackPresets: [LlmProviderPresetSpec] = [
        LlmProviderPresetSpec(
            id: "deepseek",
            label: "DeepSeek（OpenAI 兼容）",
            description: "DeepSeek 官方标准 Chat Completions 端点",
            apiFormat: LlmApiFormat.openaiCompletions.rawValue,
            authHeaderMode: LlmAuthHeaderMode.bearer.rawValue,
            defaultBaseUrl: "https://api.deepseek.com/v1",
            defaultModel: "deepseek-chat",
            suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
            envVarHint: "DEEPSEEK_API_KEY",
            docsHint: "Authorization: Bearer <DEEPSEEK_API_KEY> → /v1/chat/completions"
        ),
        LlmProviderPresetSpec(
            id: "deepseek-anthropic",
            label: "DeepSeek（Anthropic 协议）",
            description: "DeepSeek 官方 Claude Code 兼容端点",
            apiFormat: LlmApiFormat.anthropicMessages.rawValue,
            authHeaderMode: LlmAuthHeaderMode.xApiKey.rawValue,
            defaultBaseUrl: "https://api.deepseek.com/anthropic",
            defaultModel: "deepseek-chat",
            suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
            envVarHint: "ANTHROPIC_AUTH_TOKEN / DEEPSEEK_API_KEY",
            docsHint: "x-api-key + anthropic-version → /anthropic/v1/messages"
        ),
        LlmProviderPresetSpec(
            id: "anthropic",
            label: "Anthropic Claude",
            description: "Anthropic 官方 Messages API",
            apiFormat: LlmApiFormat.anthropicMessages.rawValue,
            authHeaderMode: LlmAuthHeaderMode.xApiKey.rawValue,
            defaultBaseUrl: "https://api.anthropic.com",
            defaultModel: "claude-haiku-4-5",
            suggestedModels: ["claude-haiku-4-5", "claude-sonnet-4-5"],
            envVarHint: "ANTHROPIC_API_KEY",
            docsHint: "x-api-key + anthropic-version: 2023-06-01 → /v1/messages"
        ),
        LlmProviderPresetSpec(
            id: "openai",
            label: "OpenAI",
            description: "OpenAI 官方接口",
            apiFormat: LlmApiFormat.openaiCompletions.rawValue,
            authHeaderMode: LlmAuthHeaderMode.bearer.rawValue,
            defaultBaseUrl: "https://api.openai.com/v1",
            defaultModel: "gpt-4.1-mini",
            suggestedModels: ["gpt-4.1-mini", "gpt-5-mini", "gpt-4o-mini"],
            envVarHint: "OPENAI_API_KEY",
            docsHint: "Authorization: Bearer <OPENAI_API_KEY> → /v1/chat/completions"
        ),
        LlmProviderPresetSpec(
            id: "openrouter",
            label: "OpenRouter",
            description: "多模型统一聚合路由",
            apiFormat: LlmApiFormat.openaiCompletions.rawValue,
            authHeaderMode: LlmAuthHeaderMode.bearer.rawValue,
            defaultBaseUrl: "https://openrouter.ai/api/v1",
            defaultModel: "deepseek/deepseek-chat",
            suggestedModels: ["deepseek/deepseek-chat", "anthropic/claude-haiku-4.5", "openai/gpt-4.1-mini"],
            envVarHint: "OPENROUTER_API_KEY",
            docsHint: "Authorization: Bearer <OPENROUTER_API_KEY>"
        ),
        LlmProviderPresetSpec(
            id: "zhipu",
            label: "智谱 GLM",
            description: "智谱开放平台 OpenAI 兼容端点",
            apiFormat: LlmApiFormat.openaiCompletions.rawValue,
            authHeaderMode: LlmAuthHeaderMode.bearer.rawValue,
            defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
            defaultModel: "glm-4.5-flash",
            suggestedModels: ["glm-4.5-flash", "glm-4.5-air", "glm-4.5"],
            envVarHint: "ZHIPU_API_KEY",
            docsHint: "Authorization: Bearer <API_KEY> → /api/paas/v4/chat/completions"
        ),
        LlmProviderPresetSpec(
            id: "ollama",
            label: "Ollama 本地模型",
            description: "本机 Ollama 零外网推理，默认免 API Key",
            apiFormat: LlmApiFormat.openaiCompletions.rawValue,
            authHeaderMode: LlmAuthHeaderMode.none.rawValue,
            defaultBaseUrl: "http://127.0.0.1:11434/v1",
            defaultModel: "qwen2.5-coder:7b",
            suggestedModels: ["qwen2.5-coder:7b", "deepseek-r1:8b", "llama3.2:3b"],
            docsHint: "本地无鉴权 → http://127.0.0.1:11434/v1/chat/completions"
        ),
        LlmProviderPresetSpec(
            id: "custom",
            label: "自定义",
            description: "任意兼容 OpenAI Chat / Responses / Anthropic Messages 的端点",
            apiFormat: LlmApiFormat.openaiCompletions.rawValue,
            authHeaderMode: LlmAuthHeaderMode.bearer.rawValue,
            defaultBaseUrl: "",
            defaultModel: "",
            suggestedModels: []
        ),
    ]
}
