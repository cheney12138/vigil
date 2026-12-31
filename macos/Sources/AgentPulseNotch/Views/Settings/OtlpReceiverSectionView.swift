import AppKit
import SwiftUI

// ============================================================================
// OtlpReceiverSectionView — 本地 Loopback OTLP/HTTP 通用协议接入卡片（M9.1）
//
// 渲染红线：
// 1. 严禁使用高开销或禁用 SwiftUI 修饰符与动态布局容器；
// 2. 保持低噪、克制、清晰的信息层次，不堆砌无关指标或发光装饰。
// ============================================================================

enum OtlpReceiverPresentation {
    enum ConfigPreset: String, CaseIterable, Identifiable, Sendable {
        case genericSdk
        case pythonGoSdk
        case advancedNative

        var id: String { rawValue }

        var title: String {
            switch self {
            case .genericSdk:
                return "通用 OTel / 框架"
            case .pythonGoSdk:
                return "Python / Go SDK"
            case .advancedNative:
                return "高级：原生工具直推"
            }
        }
    }

    static func snippet(for preset: ConfigPreset, endpoint: String) -> String {
        let normalizedEndpoint = normalizedBaseEndpoint(endpoint)
        switch preset {
        case .genericSdk:
            return """
            # LangGraph / Google ADK / Vercel AI SDK / Strands / PydanticAI / 自研 Agent
            export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
            export OTEL_EXPORTER_OTLP_ENDPOINT=\(normalizedEndpoint)
            """

        case .pythonGoSdk:
            return """
            # Python / Go OTel SDK 默认走 gRPC (:4317)，直连 Vigil 需显式指定 http/protobuf
            export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
            export OTEL_EXPORTER_OTLP_ENDPOINT=\(normalizedEndpoint)
            export OTEL_TRACES_EXPORTER=otlp
            export OTEL_LOGS_EXPORTER=otlp
            """

        case .advancedNative:
            return """
            # 仅在禁用上方原生监听、需要纯 OTLP 旁路观测时使用（原生接入时会自动防重）
            # Antigravity CLI v1.5.25+ / App v2.39.0+:
            export ANTIGRAVITY_OTEL_ENABLED=true
            export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
            export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=\(normalizedEndpoint)

            # Claude Code (需开启 Beta 开关才会推送 Traces):
            export CLAUDE_CODE_ENABLE_TELEMETRY=1
            export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1
            export OTEL_LOGS_EXPORTER=otlp
            export OTEL_TRACES_EXPORTER=otlp
            export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
            export OTEL_EXPORTER_OTLP_ENDPOINT=\(normalizedEndpoint)
            """
        }
    }

    static func presetNote(for preset: ConfigPreset) -> String {
        switch preset {
        case .genericSdk:
            return "适用于任意支持 OpenTelemetry GenAI 规范的框架与自研工具；无本地 OTLP 的 IDE（Cursor、Windsurf、Trae、Qoder）继续走原生 Hook 通道。"
        case .pythonGoSdk:
            return "Python 需安装 opentelemetry-exporter-otlp-proto-http；建议按进程传入而非写入全局 ~/.zshrc，避免影响其他本地服务。"
        case .advancedNative:
            return "Antigravity、Claude Code、Codex、Pi、Copilot 等主力工具已内置原生监听与 Hook 护栏，日常使用无需手动配置 OTLP。"
        }
    }

    static func statusSummary(for status: OtlpReceiverStatus?) -> (text: String, isHealthy: Bool, isWarning: Bool) {
        guard let status else {
            return ("正在读取接收服务状态…", false, false)
        }
        switch status.state {
        case .listening:
            return ("监听中 · \(status.endpoint)", true, false)
        case .disabled:
            return ("已停用 · 仅按需接收本机工具状态", false, false)
        case .portConflict:
            return ("端口 \(status.port) 被占用 · 请更换端口后保存", false, true)
        case .error:
            let detail = status.errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !detail.isEmpty {
                return ("接收服务异常 · \(detail)", false, true)
            }
            return ("接收服务启动异常 · 请检查端口与权限", false, true)
        }
    }

    static func telemetrySummary(for status: OtlpReceiverStatus) -> String {
        if status.processedEvents > 0 || !status.activeAgents.isEmpty {
            var summary = "已收 \(status.processedEvents) 条事件 · 接入 \(status.activeAgents.count) 个工具"
            if status.deduplicatedBatches > 0 {
                summary += " · 已防重跳过 \(status.deduplicatedBatches) 批"
            }
            return summary
        }
        return "等待其他 AI 工具推送 · 仅限本机访问"
    }

    static func integrationMetaText(for item: OtlpToolIntegrationStatus) -> String {
        let mechanismLabel: String
        switch item.mechanism {
        case .configFile:
            mechanismLabel = "配置文件"
        case .shellWrapper:
            mechanismLabel = "独立命令包装"
        }

        var parts: [String] = []
        let trimmedPath = item.configPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedPath.isEmpty {
            parts.append(trimmedPath)
        }
        parts.append(mechanismLabel)

        if item.installed {
            if let hint = item.restartHint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
                parts.append(hint)
            }
        } else if let ext = item.externalEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines), !ext.isEmpty {
            parts.append("当前指向 \(ext)")
        }

        return parts.joined(separator: " · ")
    }

    private static func normalizedBaseEndpoint(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return "http://\(OtlpReceiverStatus.defaultHost):\(OtlpReceiverStatus.defaultPort)"
        }
        if trimmed.hasSuffix("/") {
            return String(trimmed.dropLast())
        }
        return trimmed
    }
}

struct OtlpReceiverSectionView: View {
    let store: PulseStore
    let embeddedInDisclosure: Bool

    @State private var selectedPreset: OtlpReceiverPresentation.ConfigPreset = .genericSdk
    @State private var portInput: String
    @State private var showPortConfig: Bool
    @State private var showConfigSnippet: Bool
    @State private var showUndetectedTools: Bool
    @State private var copiedConfigRecently: Bool = false
    @State private var copyFeedbackTask: Task<Void, Never>?
    @FocusState private var isPortFieldFocused: Bool

    @MainActor
    static func disclosureSummary(for store: PulseStore) -> String {
        let port = store.otlpReceiverStatus?.port ?? OtlpReceiverStatus.defaultPort
        let enabled = store.otlpReceiverStatus?.enabled ?? true
        return enabled ? "已开启 · 端口 \(port)" : "已关闭 · 端口 \(port)"
    }

    init(
        store: PulseStore,
        initialShowConfig: Bool = false,
        initialShowUndetectedTools: Bool = false,
        embeddedInDisclosure: Bool = false
    ) {
        self.store = store
        self.embeddedInDisclosure = embeddedInDisclosure
        let initialPort = store.otlpReceiverStatus?.port ?? OtlpReceiverStatus.defaultPort
        self._portInput = State(initialValue: String(initialPort))
        self._showPortConfig = State(initialValue: false)
        self._showConfigSnippet = State(initialValue: initialShowConfig)
        self._showUndetectedTools = State(initialValue: initialShowUndetectedTools)
    }

    private var currentStatus: OtlpReceiverStatus? {
        store.otlpReceiverStatus
    }

    private var effectiveEnabled: Bool {
        currentStatus?.enabled ?? true
    }

    private var currentPort: Int {
        currentStatus?.port ?? OtlpReceiverStatus.defaultPort
    }

    private var currentEndpoint: String {
        if let endpoint = currentStatus?.endpoint, !endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return endpoint
        }
        return "http://\(OtlpReceiverStatus.defaultHost):\(currentPort)"
    }

    private var parsedInputPort: Int? {
        let trimmed = portInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let value = Int(trimmed), (1024...65535).contains(value) else {
            return nil
        }
        return value
    }

    private var canSavePort: Bool {
        guard let parsed = parsedInputPort else { return false }
        return parsed != currentPort && !store.isOtlpReceiverUpdating
    }

    private var statusDotColor: Color {
        let summary = OtlpReceiverPresentation.statusSummary(for: currentStatus)
        if summary.isHealthy {
            return PulsePalette.emerald
        }
        if summary.isWarning {
            return PulsePalette.amber
        }
        return VigilSettingsTheme.metaText
    }

    private var displayedErrorText: String? {
        let storeErr = store.otlpReceiverError?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let storeErr, !storeErr.isEmpty {
            return storeErr
        }
        let statusErr = currentStatus?.errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let statusErr, !statusErr.isEmpty, currentStatus?.state != .error {
            return statusErr
        }
        return nil
    }

    private var visibleIntegrations: [OtlpToolIntegrationStatus] {
        let all = currentStatus?.integrations ?? []
        let installed = all.filter(\.installed)
        let detectedOnly = all.filter { !$0.installed && $0.detectedOnDisk }
        return installed + detectedOnly
    }

    private var uninstalledIntegrations: [OtlpToolIntegrationStatus] {
        let all = currentStatus?.integrations ?? []
        return all.filter { !$0.installed && !$0.detectedOnDisk }
    }

    @ViewBuilder
    private var sectionRows: some View {
        statusHeaderRow

        if effectiveEnabled {
            VigilSettingsDivider()
            telemetryAndPortRow
            VigilSettingsDivider()
            toolIntegrationsRow
            VigilSettingsDivider()
            manualSnippetRow
        }
    }

    var body: some View {
        Group {
            if embeddedInDisclosure {
                VStack(spacing: 0) {
                    sectionRows
                }
            } else {
                VigilSettingsSection("其他 AI 工具接入") {
                    sectionRows
                }
            }
        }
        .onAppear {
            if store.otlpReceiverStatus == nil && store.isConnected {
                store.refreshOtlpReceiverStatus()
            }
        }
        .onChange(of: store.otlpReceiverStatus?.port) { _, newPort in
            guard let newPort, !isPortFieldFocused else { return }
            let nextText = String(newPort)
            if portInput != nextText {
                portInput = nextText
            }
        }
        .onDisappear {
            copyFeedbackTask?.cancel()
            copyFeedbackTask = nil
        }
    }

    private var statusHeaderRow: some View {
        let summary = OtlpReceiverPresentation.statusSummary(for: currentStatus)
        return HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .center, spacing: 5) {
                    Text("本机协议接收服务")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    VigilSettingsInfoTipButton(
                        text: "仅监听 127.0.0.1 本机地址，零云端上传。为未内置原生监听的工具（如 Qwen Code、OpenCode、Goose、CodeBuddy 等）提供安全一键接入（不改动全局环境变量）；主力 7 工具继续走上方原生监听。"
                    )
                }

                HStack(alignment: .center, spacing: 6) {
                    Circle()
                        .fill(statusDotColor)
                        .frame(width: 6, height: 6)
                    Text(summary.text)
                        .font(VigilSettingsTypography.body)
                        .monospacedDigit()
                        .foregroundStyle(
                            summary.isWarning
                                ? PulsePalette.amber
                                : (summary.isHealthy ? VigilSettingsTheme.bodyEmphasis : VigilSettingsTheme.rowDescription)
                        )
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let errorText = displayedErrorText {
                    Text(errorText)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(PulsePalette.amber)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            VigilAnimatedToggle(
                isOn: effectiveEnabled,
                accessibilityTitle: "本机协议接收服务",
                isDisabled: store.isOtlpReceiverUpdating
            ) { enabled in
                store.setOtlpReceiverEnabled(enabled)
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var telemetryAndPortRow: some View {
        let status = currentStatus ?? OtlpReceiverStatus.placeholderDisabled
        let agents = Array(status.activeAgents.prefix(4))
        let showRestoreDefault = currentPort != OtlpReceiverStatus.defaultPort
            || (parsedInputPort != nil && parsedInputPort != OtlpReceiverStatus.defaultPort)
        let isPortForcedVisible = isPortFieldFocused
            || currentPort != OtlpReceiverStatus.defaultPort
            || status.state == .portConflict
            || status.state == .error
        let isPortExpanded = showPortConfig || isPortForcedVisible

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(OtlpReceiverPresentation.telemetrySummary(for: status))
                        .font(VigilSettingsTypography.body)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)

                    if !agents.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(agents) { agent in
                                VigilSoftTag(
                                    title: "\(agent.displayName) · \(agent.eventCount)",
                                    tint: PulsePalette.sky,
                                    fillOpacity: 0.12
                                )
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VigilDisclosureLink(
                    title: "端口 \(currentPort)",
                    isExpanded: isPortExpanded
                ) {
                    if !isPortForcedVisible {
                        showPortConfig.toggle()
                    }
                }
                .monospacedDigit()
                .layoutPriority(1)
            }

            if isPortExpanded {
                HStack(spacing: 8) {
                    Text("监听端口")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    TextField("12138", text: $portInput)
                        .font(VigilSettingsTypography.codeMedium)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .textFieldStyle(.plain)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 76)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.black.opacity(0.28))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(Color.white.opacity(isPortFieldFocused ? 0.26 : 0.10), lineWidth: 1)
                                )
                        )
                        .focused($isPortFieldFocused)
                        .onSubmit {
                            commitPortInput()
                        }

                    VigilActionButton(
                        title: store.isOtlpReceiverUpdating && store.updatingOtlpToolId == nil ? "保存中…" : "保存端口",
                        tone: canSavePort ? .accent : .neutral,
                        compact: true
                    ) {
                        commitPortInput()
                    }
                    .disabled(!canSavePort)
                    .opacity(canSavePort ? 1.0 : 0.45)

                    if showRestoreDefault {
                        VigilGhostLinkButton(title: "恢复 12138", icon: nil) {
                            portInput = String(OtlpReceiverStatus.defaultPort)
                            store.setOtlpReceiverPort(OtlpReceiverStatus.defaultPort)
                        }
                        .disabled(store.isOtlpReceiverUpdating)
                        .opacity(store.isOtlpReceiverUpdating ? 0.45 : 1.0)
                    }

                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(VigilSettingsTheme.insetSurface)
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
    }

    private var toolIntegrationsRow: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text("一键接入其他 AI 工具")
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                Text("按工具独立配置或命令级包装安全接入，不改动全局环境变量")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if visibleIntegrations.isEmpty {
                Text("暂未在本机探测到其他已安装的可接入工具")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.vertical, 2)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(visibleIntegrations) { item in
                        toolIntegrationItemRow(item)
                    }
                }
            }

            if !uninstalledIntegrations.isEmpty {
                VigilDisclosureLink(
                    title: "查看其他可一键接入的工具 (\(uninstalledIntegrations.count))",
                    isExpanded: showUndetectedTools
                ) {
                    showUndetectedTools.toggle()
                }

                if showUndetectedTools {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(uninstalledIntegrations) { item in
                            toolIntegrationItemRow(item)
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
    }

    private func toolIntegrationItemRow(_ item: OtlpToolIntegrationStatus) -> some View {
        let isThisToolBusy = store.updatingOtlpToolId == item.toolId
        let isDisabled = store.isOtlpReceiverUpdating

        return HStack(alignment: .center, spacing: 12) {
            AgentLogoView(
                agentType: item.toolId,
                isProcessing: false,
                size: 32,
                isVisible: false,
                presentationStyle: .showcase3D
            )

            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .center, spacing: 8) {
                    Text(item.displayName)
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    integrationStatusBadge(for: item)
                }

                Text(OtlpReceiverPresentation.integrationMetaText(for: item))
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                if item.installed && item.needsPortSync {
                    VigilActionButton(
                        title: isThisToolBusy ? "同步中…" : "同步端口",
                        tone: .accent,
                        compact: true
                    ) {
                        store.installOtlpTool(item.toolId)
                    }
                    .disabled(isDisabled)
                    .opacity(isDisabled ? 0.50 : 1.0)

                    VigilGhostLinkButton(title: "移除", icon: nil) {
                        store.uninstallOtlpTool(item.toolId)
                    }
                    .disabled(isDisabled)
                    .opacity(isDisabled ? 0.50 : 1.0)
                } else if item.installed {
                    VigilActionButton(
                        title: isThisToolBusy ? "移除中…" : "移除",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.uninstallOtlpTool(item.toolId)
                    }
                    .disabled(isDisabled)
                    .opacity(isDisabled ? 0.50 : 1.0)
                } else {
                    VigilActionButton(
                        title: isThisToolBusy ? "接入中…" : "一键接入",
                        tone: item.detectedOnDisk ? .accent : .neutral,
                        compact: true
                    ) {
                        store.installOtlpTool(item.toolId)
                    }
                    .disabled(isDisabled)
                    .opacity(isDisabled ? 0.50 : 1.0)
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    @ViewBuilder
    private func integrationStatusBadge(for item: OtlpToolIntegrationStatus) -> some View {
        if item.installed && item.needsPortSync {
            VigilSoftTag(title: "端口待同步", tint: PulsePalette.amber)
        } else if item.installed {
            VigilSoftTag(title: "已接入", tint: PulsePalette.emerald)
        } else if item.externalEndpoint != nil {
            VigilSoftTag(title: "已有外部配置", tint: PulsePalette.amber)
        } else if item.detectedOnDisk {
            VigilSoftTag(title: "已检测到", tint: PulsePalette.sky)
        } else {
            Text("未检测到")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
        }
    }

    private var manualSnippetRow: some View {
        let snippet = OtlpReceiverPresentation.snippet(for: selectedPreset, endpoint: currentEndpoint)
        let presetNote = OtlpReceiverPresentation.presetNote(for: selectedPreset)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                VigilDisclosureLink(
                    title: "自研 Agent / 框架手动接入",
                    isExpanded: showConfigSnippet
                ) {
                    showConfigSnippet.toggle()
                }

                Spacer(minLength: 8)

                Text(currentEndpoint)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)
            }

            if showConfigSnippet {
                ScrollView(.horizontal, showsIndicators: false) {
                    VigilSegmentedPicker(
                        options: OtlpReceiverPresentation.ConfigPreset.allCases,
                        selection: selectedPreset,
                        titleForOption: \.title,
                        expands: false
                    ) { nextPreset in
                        selectedPreset = nextPreset
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    Text(snippet)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                        .lineSpacing(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(alignment: .center, spacing: 10) {
                        Text(presetNote)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)

                        VigilActionButton(
                            title: copiedConfigRecently ? "已复制" : "复制配置",
                            icon: copiedConfigRecently ? "checkmark" : "doc.on.doc",
                            tone: copiedConfigRecently ? .emerald : .neutral,
                            compact: true
                        ) {
                            copySnippet(snippet)
                        }
                        .layoutPriority(1)
                    }
                }
                .padding(12)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(Color.white.opacity(0.06), lineWidth: 1)
                        )
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func commitPortInput() {
        let trimmed = portInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let port = Int(trimmed) else {
            store.setOtlpReceiverPort(0)
            return
        }
        store.setOtlpReceiverPort(port)
    }

    private func copySnippet(_ text: String) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)

        copiedConfigRecently = true
        copyFeedbackTask?.cancel()
        copyFeedbackTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            copiedConfigRecently = false
        }
    }
}
