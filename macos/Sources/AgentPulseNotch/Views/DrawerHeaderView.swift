import SwiftUI
import Foundation

// ============================================================================
// DrawerHeaderView — 展开抽屉顶栏：静态品牌标 + 项目 Tab + 控制按钮
//
// macOS 26 避坑：不使用 `.compositingGroup()` 与 `.blur(...)`；
// 内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

struct DrawerHeaderView: View {
    let store: PulseStore
    let onCollapse: () -> Void

    /// 顶栏品牌区归属（仅用于旧版无 workspaces/notchState 的 daemon 兜底）。
    private var brandSession: LiveSessionSnapshot? {
        if let selected = store.selectedSession, selected.liveState.isBusy { return selected }
        if let busy = store.sessions.first(where: { $0.liveState.isBusy }) { return busy }
        return store.selectedSession
    }

    private var brandAgentType: String {
        if let notch = store.notchState, !notch.brandAgentType.isEmpty {
            return notch.brandAgentType
        }
        if !store.workspaces.isEmpty {
            if let selected = store.selectedWorkspace {
                return orchestratorBrand(of: selected) ?? selected.agentTypes.first ?? "pi"
            }
            if let busy = store.workspaces.first(where: \.isBusy) {
                return orchestratorBrand(of: busy) ?? busy.agentTypes.first ?? "pi"
            }
            if let first = store.workspaces.first {
                return orchestratorBrand(of: first) ?? first.agentTypes.first ?? "pi"
            }
            return "pi"
        }
        return brandSession?.agentType ?? "pi"
    }

    /// 工作区的主控品牌：进行中的编排波次优先，其次任意编排波次（旧版 daemon 不发该字段时为 nil）。
    private func orchestratorBrand(of workspace: WorkspaceSummary) -> String? {
        if let running = workspace.waves.first(where: \.isRunning)?.orchestratorAgentType,
           !running.isEmpty {
            return running
        }
        if let orchestrated = workspace.waves.first(where: \.isOrchestrated)?.orchestratorAgentType,
           !orchestrated.isEmpty {
            return orchestrated
        }
        return nil
    }

    var body: some View {
        HStack(spacing: 8) {
            // 展开抽屉保持克制静止（仅折叠态刘海跳动吸睛），避免满屏多个 Logo 同时乱跳造成视觉干扰。
            HStack(spacing: 6) {
                AgentLogoView(agentType: brandAgentType, isProcessing: false, size: 15)

                Text("AgentPulse")
                    .font(.system(size: 12.5, weight: .semibold, design: .rounded))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
            }
            .fixedSize()

            topSwitcher
                .padding(.leading, 4)

            modeSegmentedSwitcher
            iconButton(systemName: "chevron.up", help: "收起") {
                onCollapse()
            }
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 9)
    }

    /// 顶部切换栏的数据源：资产工坊展示作用域 Tab；运行态优先项目 Tab，旧版 daemon 回落会话胶囊。
    @ViewBuilder
    private var topSwitcher: some View {
        if store.drawerMode == .assets {
            assetScopeSwitcher
        } else if store.workspaces.isEmpty {
            sessionSwitcher
        } else {
            workspaceSwitcher
        }
    }

    /// 顶栏双视图分段切换器（实时任务监控 ↔ 经验资产沉淀）：
    /// 两个模式始终并列可见，当前所在视图高亮，彻底消除「单按钮点完变身」与「纯数字 80 不知所指」的歧义。
    private var modeSegmentedSwitcher: some View {
        let isRuntime = store.drawerMode == .runtime
        let isAssets = store.drawerMode == .assets
        let running = store.activeWorkerCount
        let hasRedAlert = store.workspaces.contains(where: \.hasVisibleRedAlert)
        let pendingCount = store.pendingAssetCount

        return HStack(spacing: 2) {
            // 段 1：实时监控视图
            Button {
                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                    store.setDrawerMode(.runtime)
                }
            } label: {
                HStack(spacing: 4) {
                    if running > 0 || hasRedAlert {
                        StatusDot(
                            color: hasRedAlert ? PulsePalette.coral : PulsePalette.emerald,
                            size: 5,
                            glowing: !isRuntime
                        )
                    }
                    Text("监控")
                        .font(.system(size: 9.5, weight: isRuntime ? .semibold : .medium))
                        .foregroundStyle(isRuntime ? PulsePalette.primaryText : PulsePalette.secondaryText)
                }
                .padding(.horizontal, 7.5)
                .padding(.vertical, 3.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(isRuntime ? PulsePalette.cardFillStrong : Color.clear)
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(isRuntime ? Color.white.opacity(0.16) : Color.clear, lineWidth: 1)
                )
                .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(.plain)
            .help("实时任务监控视图")

            // 段 2：经验资产沉淀视图
            Button {
                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                    store.setDrawerMode(.assets)
                }
            } label: {
                HStack(spacing: 3.5) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(
                            isAssets || pendingCount > 0
                                ? PulsePalette.sky
                                : PulsePalette.tertiaryText
                        )
                    Text("沉淀")
                        .font(.system(size: 9.5, weight: isAssets ? .semibold : .medium))
                        .foregroundStyle(isAssets ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    if pendingCount > 0 {
                        Text("\(pendingCount)")
                            .font(.system(size: 8.5, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 0.5)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.sky.opacity(isAssets ? 0.22 : 0.14))
                            )
                    }
                }
                .padding(.horizontal, 7.5)
                .padding(.vertical, 3.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(isAssets ? PulsePalette.sky.opacity(0.14) : Color.clear)
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(isAssets ? PulsePalette.sky.opacity(0.36) : Color.clear, lineWidth: 1)
                )
                .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(.plain)
            .help(
                pendingCount > 0
                    ? "经验沉淀工坊（共 \(pendingCount) 条待审阅规范/手册）"
                    : "经验沉淀工坊（暂无待审阅项）"
            )
        }
        .padding(2)
        .background(
            Capsule(style: .continuous)
                .fill(Color.white.opacity(0.04))
        )
        .overlay(
            Capsule(style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 1)
        )
        .fixedSize()
    }

    // MARK: - 经验工坊作用域 Tab

    private var assetScopeSwitcher: some View {
        let tabs = store.assetScopeTabs
        return headerTabScrollContainer {
            HStack(spacing: 5) {
                ForEach(tabs) { tab in
                    assetScopeTab(tab)
                }
            }
        }
    }

    private func assetScopeTab(_ tab: PulseStore.AssetScopeTab) -> some View {
        let isSelected = tab.id == store.selectedAssetScope
        return Button {
            store.selectAssetScope(tab.id)
        } label: {
            HStack(spacing: 4) {
                Text(tab.label)
                    .font(.system(size: 10, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(1)
                Text("\(tab.count)")
                    .font(.system(size: 8.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(isSelected ? PulsePalette.sky : PulsePalette.tertiaryText)
                    .fixedSize()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(
                Capsule(style: .continuous)
                    .fill(isSelected ? PulsePalette.cardFillStrong : Color.clear)
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(isSelected ? Color.white.opacity(0.16) : Color.clear, lineWidth: 1)
            )
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
    }

    // MARK: - 项目工作区 Tab（同名项目永不重复）

    private var workspaceSwitcher: some View {
        let visible = Array(uniqueWorkspaces.prefix(6))
        return headerTabScrollContainer {
            HStack(spacing: 5) {
                ForEach(visible) { workspace in
                    workspaceTab(workspace)
                }
            }
        }
    }

    /// 顶栏水平切换容器：占满中间全部可用宽度，内容较少时靠右对齐，溢出时支持横向滚动并以 10pt 柔边渐隐。
    private func headerTabScrollContainer<Content: View>(
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        GeometryReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                content()
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .frame(minWidth: proxy.size.width, alignment: .trailing)
            }
            .frame(width: proxy.size.width, height: 24)
            .overlay(alignment: .leading) {
                LinearGradient(
                    colors: [PulsePalette.island, PulsePalette.island.opacity(0)],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: 10)
                .allowsHitTesting(false)
            }
            .overlay(alignment: .trailing) {
                LinearGradient(
                    colors: [PulsePalette.island.opacity(0), PulsePalette.island],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: 10)
                .allowsHitTesting(false)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .frame(height: 24)
    }

    /// 同名项目只留一个 Tab（按项目名/cwd 去重）—— 彻底告别 3 个重复的 agentBuild。
    private var uniqueWorkspaces: [WorkspaceSummary] {
        var seen = Set<String>()
        var unique: [WorkspaceSummary] = []
        for workspace in store.workspaces {
            let key = workspace.projectName.isEmpty ? workspace.cwd : workspace.projectName
            if seen.insert(key).inserted {
                unique.append(workspace)
            }
        }
        return unique
    }

    private func workspaceTab(_ workspace: WorkspaceSummary) -> some View {
        let isSelected = workspace.id == store.selectedWorkspaceId
        let isWorkspaceRunning = workspace.isBusy && workspace.waves.contains(where: \.isRunning)
        let running = isWorkspaceRunning ? workspace.liveWorkerCount : 0
        let isRed = workspace.hasVisibleRedAlert
        let isAmber = workspace.hasVisibleAmberAlert
        let dotColor: Color = if isRed {
            PulsePalette.coral
        } else if isAmber {
            PulsePalette.amber
        } else if isWorkspaceRunning {
            PulsePalette.emerald
        } else {
            PulsePalette.tertiaryText
        }
        let agentType = orchestratorBrand(of: workspace) ?? workspace.agentTypes.first ?? "pi"

        return Button {
            store.selectWorkspace(workspace.id)
        } label: {
            HStack(spacing: 4.5) {
                StatusDot(color: dotColor, size: 5, glowing: isWorkspaceRunning || isRed)
                // 所有项目 Tab 一致展示所属 Agent 品牌标（空闲/未选中时轻度降噪，不再消失）
                AgentLogoView(agentType: agentType, isProcessing: false, size: 9.5)
                    .opacity(isSelected || isWorkspaceRunning ? 1.0 : 0.62)
                Text(workspace.projectName)
                    .font(.system(size: 10, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(1)
                if running > 1 {
                    Text("×\(running)")
                        .font(.system(size: 8.5, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(isRed ? PulsePalette.coral : PulsePalette.sky)
                        .fixedSize()
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(
                Capsule(style: .continuous)
                    .fill(isSelected ? PulsePalette.cardFillStrong : Color.clear)
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(isSelected ? Color.white.opacity(0.16) : Color.clear, lineWidth: 1)
            )
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .help("\(workspace.projectName)\n\(abbreviateHome(workspace.cwd))")
    }

    // MARK: - 旧版会话胶囊切换（无 workspaces 时回落）

    @ViewBuilder
    private var sessionSwitcher: some View {
        let visibleSessions = Array(store.topLevelSessions.prefix(6))
        if visibleSessions.count > 1 {
            headerTabScrollContainer {
                HStack(spacing: 5) {
                    ForEach(visibleSessions) { session in
                        sessionPill(session)
                    }
                }
            }
        } else {
            Spacer(minLength: 0)
        }
    }

    private func pillTitle(for session: LiveSessionSnapshot) -> String {
        let sameNameCount = store.topLevelSessions.filter { $0.projectName == session.projectName }.count
        let base = session.projectName
        guard sameNameCount > 1 else { return base }

        // 1) 最新一轮的 AI 叙事阶段标题（最贴近人话，取前 8 字）
        if let stageTitle = latestStageTitle(for: session) {
            return "\(base) · \(stageTitle)"
        }
        // 2) 用户指令里的有效内容（跳过英文模板前缀，优先 Task: 之后的正文）
        if let snippet = promptSnippet(session.projection.currentTurnPrompt) {
            return "\(base) · \(snippet)"
        }
        // 3) 实在分不出来，用会话 id 后缀
        return "\(base) #\(String(session.sessionId.suffix(4)))"
    }

    /// 最近一轮被内核校验接受的叙事标题（跳过校验被拒的幻觉批注）。
    private func latestStageTitle(for session: LiveSessionSnapshot) -> String? {
        for turn in session.projection.turns.reversed() {
            let title = session.projection.annotation(forTurn: turn)?.stageTitle?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let title, !title.isEmpty {
                return clippedSnippet(title)
            }
        }
        for annotation in session.projection.annotations.reversed() where annotation.isAcceptedOrOffline {
            let title = annotation.stageTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let title, !title.isEmpty {
                return clippedSnippet(title)
            }
        }
        return nil
    }

    /// 从用户指令里抽一段可读的片段：
    /// 跳过 “You are a focused implementation worker…” 这类英文模板前缀，
    /// 优先取 `Task:` 之后的正文，否则取开头前 8 字。
    private func promptSnippet(_ raw: String) -> String? {
        let normalized = raw
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }

        if let range = normalized.range(of: "Task:", options: [.caseInsensitive]) {
            let tail = normalized[range.upperBound...]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !tail.isEmpty { return clippedSnippet(String(tail)) }
        }

        let lowered = normalized.lowercased()
        let templatePrefixes = [
            "you are a", "you are an", "you're a", "your task is",
            "as an ai", "please act as", "# instructions", "instructions:",
        ]
        if templatePrefixes.contains(where: { lowered.hasPrefix($0) }) {
            // 纯模板正文里没提到任何可读指令：宁可回落 #后缀，也不把模板当标题。
            return nil
        }
        return clippedSnippet(normalized)
    }

    /// 取前 8 个字，去掉残留的标点 / 空白。
    private func clippedSnippet(_ text: String) -> String {
        let cleaned = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        return String(cleaned.prefix(8))
    }

    private func sessionPill(_ session: LiveSessionSnapshot) -> some View {
        let isSelected = session.sessionId == store.selectedSessionId
        let childCount = store.childSessions(of: session.sessionId).count
        let tint = healthColor(session.projection.health)
        let title = pillTitle(for: session)
        let prettyPath = abbreviateHome(session.cwd)

        return Button {
            store.selectSession(session.sessionId)
        } label: {
            HStack(spacing: 4) {
                StatusDot(color: tint, size: 5.5, glowing: false)
                if session.liveState.isBusy {
                    AgentLogoView(agentType: session.agentType, isProcessing: false, size: 9)
                }
                Text(title)
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(1)
                if childCount > 0 {
                    Text("+\(childCount)")
                        .font(.system(size: 8, weight: .bold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.tertiaryText)
                }
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
                Capsule(style: .continuous)
                    .fill(isSelected ? PulsePalette.cardFillStrong : PulsePalette.cardFill)
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(isSelected ? Color.white.opacity(0.22) : Color.clear, lineWidth: 1)
            )
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .help("\(title)\n\(prettyPath)")
    }

    private func iconButton(systemName: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.secondaryText)
                .frame(width: 22, height: 22)
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .help(help)
    }
}
