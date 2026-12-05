import SwiftUI
import Foundation

// ============================================================================
// DrawerHeaderView — 展开抽屉顶栏：项目 Tab + 控制按钮
//
// macOS 26 避坑：不使用 `.compositingGroup()` 与 `.blur(...)`；
// 内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

struct DrawerHeaderView: View {
    let store: PulseStore
    let onCollapse: () -> Void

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

    private var zoneDivider: some View {
        Rectangle()
            .fill(Color.white.opacity(0.12))
            .frame(width: 1, height: 13)
    }

    var body: some View {
        HStack(spacing: 0) {
            // 左中区（项目 / 作用域上下文导航）：从左边缘清爽对齐展示
            topSwitcher
                .padding(.trailing, 10)

            zoneDivider
                .padding(.trailing, 10)

            // 右区（收起控制）
            HStack(spacing: 6) {
                iconButton(systemName: "chevron.up", help: "收起") {
                    onCollapse()
                }
            }
            .fixedSize()
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 9)
    }

    /// 顶部切换栏的数据源：优先项目 Tab，旧版 daemon 回落会话胶囊。
    @ViewBuilder
    private var topSwitcher: some View {
        if store.workspaces.isEmpty {
            sessionSwitcher
        } else {
            workspaceSwitcher
        }
    }

    // MARK: - 项目工作区 Tab（同名项目永不重复）

    private var workspaceSwitcher: some View {
        HStack(spacing: 4) {
            headerTabScrollContainer {
                HStack(spacing: 5) {
                    ForEach(uniqueWorkspaces) { workspace in
                        workspaceTab(workspace)
                    }
                }
            }
            if store.hasClearableCompletedWorkspaces {
                ClearCompletedWorkspacesButton(
                    count: store.clearableCompletedWorkspaceCount,
                    action: {
                        store.clearCompletedWorkspaces()
                    }
                )
            }
        }
    }

    /// 顶栏水平切换容器：占满中间可用宽度，从左向右自然排列，溢出时支持横向滚动并在右侧以 10pt 柔边渐隐。
    private func headerTabScrollContainer<Content: View>(
        @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        GeometryReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                content()
                    .padding(.leading, 2)
                    .padding(.trailing, 10)
                    .padding(.vertical, 1)
                    .frame(minWidth: proxy.size.width, alignment: .leading)
            }
            .frame(width: proxy.size.width, height: 24)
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
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: 24)
    }

    /// 同名项目只留一个 Tab（按项目名/cwd 去重）—— 彻底告别 3 个重复的 agentBuild；
    /// Multica 需求工作区则按 `workspace.id` 独立保留，确保不同需求各有专属 Tab。
    private var uniqueWorkspaces: [WorkspaceSummary] {
        var seen = Set<String>()
        var unique: [WorkspaceSummary] = []
        for workspace in store.workspaces {
            let isMultica = workspace.id.hasPrefix("multica:") || workspace.multicaRequirement != nil
            let key: String = if isMultica {
                workspace.id
            } else {
                workspace.projectName.isEmpty ? workspace.cwd : workspace.projectName
            }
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
        let isWaiting = workspace.hasWaitingUser
        let dotColor: Color = if isRed {
            PulsePalette.coral
        } else if isWaiting {
            PulsePalette.amber
        } else if isWorkspaceRunning {
            PulsePalette.emerald
        } else {
            Color.white.opacity(0.24)
        }
        return Button {
            store.selectWorkspace(workspace.id)
        } label: {
            HStack(spacing: 4.5) {
                StatusDot(color: dotColor, size: 5, glowing: isWorkspaceRunning || isRed || isWaiting)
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
        .focusable(false)
        .focusEffectDisabled()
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
        .focusable(false)
        .focusEffectDisabled()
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
        .focusable(false)
        .focusEffectDisabled()
        .help(help)
    }
}

private struct ClearCompletedWorkspacesButton: View {
    let count: Int
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button {
            if reduceMotion {
                action()
            } else {
                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                    action()
                }
            }
        } label: {
            Image(systemName: "eraser")
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.tertiaryText)
                .frame(width: 20, height: 20)
                .background(
                    Circle()
                        .fill(Color.white.opacity(isHovered ? 0.12 : 0.03))
                )
                .overlay(
                    Circle()
                        .stroke(Color.white.opacity(isHovered ? 0.16 : 0.0), lineWidth: 0.75)
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: isHovered)
        .help("一键清理已完成任务 (\(count))")
        .accessibilityLabel("一键清理已完成任务")
    }
}
