import SwiftUI
import Foundation

// ============================================================================
// DrawerSharedComponents — 展开抽屉共享原语、格式化工具与旧版兼容卡片
//
// macOS 26 避坑：全文件不使用 `.compositingGroup()` 与 `.blur(...)`；
// 所有动效只用 `.opacity` + `.spring(...)`；内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

/// 图标 + 标签 + 正文的紧凑一行（实质改动 / 关键取舍 / 建议动作）。
struct LabeledLine: View {
    let icon: String
    let label: String
    let text: String
    let tint: Color
    /// 正文最大行数（nil = 不限制）；叙事卡传入 2，收住小作文的压迫感。
    var lineLimit: Int? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 5) {
            Image(systemName: icon)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 10, alignment: .center)
                .padding(.top, 2)
            Text(label)
                .font(NotchTypography.microBadge)
                .foregroundStyle(tint.opacity(0.9))
                .padding(.top, 2)
                .fixedSize()
            Text(text)
                .font(NotchTypography.rowSecondaryRegular)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.bodyText)
                .lineLimit(lineLimit)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }
}

/// 一行紧凑告警条：红/琥珀左竖线 + 一句具体原因 + （可选）小巧的「复制纠偏指令」。
///
/// v0.8 降噪核心：告警只以这个形态贴在卡片内部，绝不再独立成一块占半屏的大红 / 大黄卡。
struct CompactAlertStrip: View {
    let reason: String
    let isCritical: Bool
    /// 只有真正拿到了纠偏指令，右侧才会出现复制按钮（否则整条只有一句原因）。
    var steeringPrompt: String? = nil
    var onCopy: (String) -> Void
    var actionLabel: String? = nil
    var actionIcon: String? = "arrow.up.forward.app"
    var actionHelp: String? = nil
    var onAction: (() -> Void)? = nil

    @State private var isExpanded = false

    private var tint: Color { isCritical ? PulsePalette.coral : PulsePalette.warn }

    private var canExpand: Bool {
        reason.count > 42 || reason.contains("\n")
    }

    var body: some View {
        HStack(alignment: isExpanded ? .top : .center, spacing: 5) {
            if canExpand {
                Button {
                    isExpanded.toggle()
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(reason)
                            .font(NotchTypography.rowSecondary)
                            .lineSpacing(2)
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(isExpanded ? nil : 2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Text(isExpanded ? "收起 ⌃" : "展开 ⌄")
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(tint.opacity(0.85))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help(reason)
            } else {
                Text(reason)
                    .font(NotchTypography.rowSecondary)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(reason)
            }

            Spacer(minLength: 4)

            if let prompt = steeringPrompt, !prompt.isEmpty {
                capsuleButton(
                    label: "复制纠偏指令",
                    icon: nil,
                    help: "把这条纠偏指令复制到剪贴板，直接粘给 Agent"
                ) {
                    onCopy(prompt)
                }
            }

            if let actionLabel, !actionLabel.isEmpty, let onAction {
                capsuleButton(
                    label: actionLabel,
                    icon: actionIcon,
                    help: actionHelp,
                    action: onAction
                )
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(isCritical ? tint.opacity(0.075) : PulsePalette.silkElevatedFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(isCritical ? tint.opacity(0.24) : tint.opacity(0.18), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
    }

    @ViewBuilder
    private func capsuleButton(
        label: String,
        icon: String?,
        help: String?,
        action: @escaping () -> Void
    ) -> some View {
        let button = Button {
            action()
        } label: {
            HStack(spacing: 3) {
                if let icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: 9, weight: .semibold))
                }
                Text(label)
                    .font(NotchTypography.microBadge)
                    .lineLimit(1)
            }
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(tint.opacity(isCritical ? 0.16 : 0.12))
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)

        if let help {
            button.help(help)
        } else {
            button
        }
    }
}

/// v1.2 跨 Agent 并发文件撞车横幅：克制的深珊瑚警示条 + 可点击打开的撞车文件胶囊 + 冲突 Agent 快捷跳转 + 一键复制协调指令。
struct FileConflictBanner: View {
    let conflicts: [FileConflictDetail]
    let activeConflictPrompt: String?
    var workspaceCwd: String? = nil
    var onCopyPrompt: (String) -> Void
    var onOpenFile: ((String) -> Void)? = nil
    var onFocusSession: ((String) -> Void)? = nil
    var focusableSessionIds: Set<String>? = nil
    var onIsolateWorktree: (() -> Void)? = nil
    var isIsolatingWorktree: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hoveredFileId: String? = nil
    @State private var hoveredSessionId: String? = nil

    private struct ConflictFileItem: Identifiable, Equatable {
        var id: String { path.isEmpty ? name : path }
        let path: String
        let name: String
    }

    private struct ConflictAgentTarget: Identifiable, Equatable {
        var id: String { sessionId }
        let sessionId: String
        let label: String
    }

    private var uniqueFiles: [ConflictFileItem] {
        var seen = Set<String>()
        var items: [ConflictFileItem] = []
        for conflict in conflicts {
            let trimmedPath = conflict.filePath.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedName = conflict.fileName.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = trimmedName.isEmpty ? fileName(trimmedPath) : trimmedName
            let resolvedPath = trimmedPath.isEmpty ? resolvedName : trimmedPath
            guard !resolvedName.isEmpty, seen.insert(resolvedPath).inserted else { continue }
            items.append(ConflictFileItem(path: resolvedPath, name: resolvedName))
        }
        return items
    }

    private var uniqueAgentLabels: [String] {
        var seen = Set<String>()
        var labels: [String] = []
        for conflict in conflicts {
            for raw in conflict.agentLabels {
                let label = singleLinePrompt(raw)
                guard !label.isEmpty, seen.insert(label).inserted else { continue }
                labels.append(label)
            }
        }
        return labels
    }

    private var uniqueAgentTargets: [ConflictAgentTarget] {
        var seen = Set<String>()
        var targets: [ConflictAgentTarget] = []
        for conflict in conflicts {
            let fallbackLabel = conflict.agentLabels.compactMap { raw -> String? in
                let cleaned = singleLinePrompt(raw)
                return cleaned.isEmpty ? nil : cleaned
            }.first
            for (index, rawSessionId) in conflict.sessionIds.enumerated() {
                let sid = rawSessionId.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !sid.isEmpty, seen.insert(sid).inserted else { continue }
                let rawLabel = index < conflict.agentLabels.count ? conflict.agentLabels[index] : nil
                let cleanedLabel = rawLabel.map(singleLinePrompt)
                let resolvedLabel = (cleanedLabel?.isEmpty == false ? cleanedLabel! : nil)
                    ?? fallbackLabel
                    ?? sid
                targets.append(ConflictAgentTarget(sessionId: sid, label: resolvedLabel))
            }
        }
        return targets
    }

    private var trimmedPrompt: String? {
        guard let raw = activeConflictPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var canOpenFiles: Bool {
        onOpenFile != nil || !(workspaceCwd ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        let files = uniqueFiles
        let maxVisibleFiles = onIsolateWorktree != nil ? 2 : 3
        let visibleFiles = Array(files.prefix(maxVisibleFiles))
        let labels = uniqueAgentLabels
        let agentTargets = Array(uniqueAgentTargets.prefix(3))

        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 5) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PulsePalette.coral)

                Text("多个 AI 正在修改同一文件")
                    .font(NotchTypography.sectionHeader)
                    .foregroundStyle(PulsePalette.coral)
                    .fixedSize()

                ForEach(visibleFiles) { item in
                    fileCapsule(item)
                }

                if files.count > maxVisibleFiles {
                    Text("等 \(files.count) 个")
                        .font(NotchTypography.microBadgeMedium)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                        .fixedSize()
                }

                Spacer(minLength: 4)

                if let onIsolateWorktree {
                    Button {
                        onIsolateWorktree()
                    } label: {
                        HStack(alignment: .center, spacing: 3) {
                            if isIsolatingWorktree {
                                ProgressView()
                                    .controlSize(.mini)
                                    .scaleEffect(0.6)
                                    .frame(width: 9, height: 9)
                            } else {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 9, weight: .semibold))
                            }
                            Text("隔离到新目录")
                                .font(NotchTypography.microBadge)
                                .lineLimit(1)
                        }
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.15))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.28), lineWidth: 0.75)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .disabled(isIsolatingWorktree)
                    .opacity(isIsolatingWorktree ? 0.6 : 1.0)
                    .help("新建独立 Git 分支目录并复制接力指令，不会自动迁走当前窗口")
                }

                if let prompt = trimmedPrompt {
                    Button {
                        onCopyPrompt(prompt)
                    } label: {
                        Text("复制避让指令")
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                            .foregroundStyle(PulsePalette.coral)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.coral.opacity(0.16))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .help("复制避让指令到剪贴板，发给 Agent 避免文件覆盖冲突")
                }
            }

            let hasFocusableTarget = agentTargets.contains { isFocusableTarget($0) }
            if hasFocusableTarget {
                HStack(alignment: .center, spacing: 5) {
                    Text("涉及：")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .fixedSize()

                    ForEach(Array(agentTargets.enumerated()), id: \.element.id) { index, target in
                        if index > 0 {
                            Text("·")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.secondaryText.opacity(0.6))
                                .fixedSize()
                        }
                        if isFocusableTarget(target) {
                            agentFocusLink(target)
                        } else {
                            Text(target.label)
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }

                    Spacer(minLength: 0)
                }
            } else {
                let participantLabels = agentTargets.isEmpty ? labels : agentTargets.map(\.label)
                if !participantLabels.isEmpty {
                    Text("涉及：\(participantLabels.joined(separator: " · "))")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.065))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(PulsePalette.coral.opacity(0.24), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    @ViewBuilder
    private func fileCapsule(_ item: ConflictFileItem) -> some View {
        let isHovered = hoveredFileId == item.id && canOpenFiles
        let pill = Text(item.name)
            .font(NotchTypography.microBadgeMono)
            .foregroundStyle(isHovered ? Color.white : PulsePalette.primaryText)
            .lineLimit(1)
            .truncationMode(.middle)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.12 : 0.05))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .stroke(
                        isHovered ? PulsePalette.coral.opacity(0.28) : Color.clear,
                        lineWidth: 0.75
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
            .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)

        if canOpenFiles {
            Button {
                triggerOpenFile(item.path)
            } label: {
                pill
            }
            .buttonStyle(.plain)
            .onHover { hovering in
                if hovering {
                    hoveredFileId = item.id
                } else if hoveredFileId == item.id {
                    hoveredFileId = nil
                }
            }
            .help("在默认编辑器中打开 \(item.path)")
        } else {
            pill
        }
    }

    private func triggerOpenFile(_ path: String) {
        if let onOpenFile {
            onOpenFile(path)
            return
        }
        let cwd = (workspaceCwd ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let target = FileDiffReader.resolveInspectableFileURL(cwd: cwd, filePath: path),
              FileManager.default.fileExists(atPath: target.url.path) else {
            return
        }
        FileEditorLauncher.openFile(target.url)
    }

    private func isFocusableTarget(_ target: ConflictAgentTarget) -> Bool {
        onFocusSession != nil && (focusableSessionIds == nil || focusableSessionIds!.contains(target.sessionId))
    }

    static func focusableSessionIds(
        for conflicts: [FileConflictDetail],
        in workspace: WorkspaceSummary?,
        sessions: [LiveSessionSnapshot]
    ) -> Set<String> {
        let workers = workspace?.waves.flatMap(\.workers) ?? []
        var seenSessionIds = Set<String>()
        var seenWindowKeys = Set<String>()
        var representativeIds: [String] = []

        for conflict in conflicts {
            for rawSessionId in conflict.sessionIds {
                let sid = rawSessionId.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !sid.isEmpty, seenSessionIds.insert(sid).inserted else { continue }

                let session = sessions.first(where: { $0.sessionId == sid })
                let worker = workers.first(where: { $0.sessionId == sid })

                // 同宿主的内置子代理且无独立终端上下文时，点击跳转只会聚焦同一个宿主窗口，不单独渲染跳转钮。
                let rawParent = session?.parentSessionId ?? worker?.parentSessionId
                let hasParent = !(rawParent?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                if hasParent && session?.terminal == nil {
                    continue
                }

                let windowKey = hostWindowDeduplicationKey(
                    sessionId: sid,
                    session: session,
                    worker: worker
                )
                if seenWindowKeys.insert(windowKey).inserted {
                    representativeIds.append(sid)
                }
            }
        }

        // 所有参与者都在同一个宿主/终端窗口内时，无需展示任何跳转钮。
        guard representativeIds.count > 1 else { return [] }
        return Set(representativeIds)
    }

    private static func hostWindowDeduplicationKey(
        sessionId: String,
        session: LiveSessionSnapshot?,
        worker: WaveWorkerSummary?
    ) -> String {
        let agentType = (session?.agentType ?? worker?.agentType ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        if let terminal = session?.terminal {
            let paneToken = [
                terminal.itermSessionId,
                terminal.tmuxPane,
                terminal.weztermPane,
                terminal.kittyWindowId,
                terminal.zellijPaneId,
                terminal.cmuxSurfaceId,
            ]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
            let ttyToken = terminal.tty?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let pidToken = terminal.hostPid.map(String.init) ?? ""
            let programToken = (terminal.termBundleId ?? terminal.termProgram ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            let parts = [programToken, pidToken, ttyToken, paneToken ?? ""].filter { !$0.isEmpty }
            if !parts.isEmpty {
                return "\(agentType)::term:\(parts.joined(separator: "|"))"
            }
            return "\(agentType)::term"
        }

        if !agentType.isEmpty {
            return "\(agentType)::gui"
        }
        return "unknown::\(sessionId)"
    }

    @ViewBuilder
    private func agentFocusLink(_ target: ConflictAgentTarget) -> some View {
        let isHovered = hoveredSessionId == target.sessionId
        Button {
            onFocusSession?(target.sessionId)
        } label: {
            HStack(spacing: 2) {
                Text(target.label)
                    .font(NotchTypography.microBadgeMedium)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Image(systemName: "arrow.up.forward")
                    .font(.system(size: 8, weight: .semibold))
            }
            .foregroundStyle(isHovered ? Color.white : PulsePalette.bodyText)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.11 : 0.05))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(Color.white.opacity(isHovered ? 0.16 : 0.08), lineWidth: 0.75)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(.plain)
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .onHover { hovering in
            if hovering {
                hoveredSessionId = target.sessionId
            } else if hoveredSessionId == target.sessionId {
                hoveredSessionId = nil
            }
        }
        .help("切到「\(target.label)」所在窗口")
    }
}

/// Phase 6B: 同仓不同 Worktree 触及相同文件的轻量温和提醒条（琥珀/柔和信息色，绝不用红色报错风格）。
struct SiblingWorktreeOverlapBanner: View {
    let overlaps: [SiblingWorktreeOverlap]
    var onOpenFile: ((String) -> Void)? = nil

    private struct OverlapSummaryItem: Identifiable {
        var id: String { "\(branchLabel)::\(fileName)" }
        let branchLabel: String
        let fileName: String
        let filePath: String
    }

    private var summaryItems: [OverlapSummaryItem] {
        var seen = Set<String>()
        var items: [OverlapSummaryItem] = []
        for overlap in overlaps {
            let trimmedBranch = overlap.siblingBranch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let trimmedWorkspace = overlap.siblingWorkspaceName.trimmingCharacters(in: .whitespacesAndNewlines)
            let branchLabel = !trimmedBranch.isEmpty
                ? trimmedBranch
                : (!trimmedWorkspace.isEmpty ? trimmedWorkspace : "兄弟工作区")
            let trimmedName = overlap.fileName.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedFile = !trimmedName.isEmpty ? trimmedName : fileName(overlap.filePath)
            let dedupe = "\(branchLabel)::\(resolvedFile)"
            guard !resolvedFile.isEmpty, seen.insert(dedupe).inserted else { continue }
            items.append(
                OverlapSummaryItem(
                    branchLabel: branchLabel,
                    fileName: resolvedFile,
                    filePath: overlap.filePath
                )
            )
        }
        return items
    }

    var body: some View {
        let items = summaryItems
        if !items.isEmpty {
            let primary = items[0]
            let extraCount = max(0, items.count - 1)
            let message = extraCount == 0
                ? "另一副本目录（\(primary.branchLabel)）也改了 \(primary.fileName)，合并时注意冲突"
                : "另一副本目录（\(primary.branchLabel)）等也改了 \(primary.fileName) 等 \(items.count) 个文件，合并时注意冲突"

            HStack(alignment: .center, spacing: 6) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)

                Text(message)
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(items.count == 1 ? message : "\(message)\n涉及：\(items.map(\.filePath).joined(separator: "\n"))")

                if let onOpenFile, !primary.filePath.isEmpty {
                    Button {
                        onOpenFile(primary.filePath)
                    } label: {
                        Text(primary.fileName)
                            .font(NotchTypography.microBadgeMono)
                            .foregroundStyle(PulsePalette.amber)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.amber.opacity(0.12))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .help("打开重叠文件 \(primary.filePath)")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.06))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(PulsePalette.amber.opacity(0.20), lineWidth: 1)
            )
        }
    }
}

/// M10.2: 跨 Worktree / 跨 Agent 接口契约破坏性变更冲突横幅（琥珀提示条 + 一键复制同步指令）。
struct ContractConflictBanner: View {
    let conflicts: [ContractConflictDetail]
    var onCopySyncPrompt: ((String) -> Void)? = nil

    static func summaryText(for conflicts: [ContractConflictDetail]) -> String {
        guard let primary = conflicts.first else { return "" }

        let nonEmpty: (String?) -> String? = { raw in
            guard let raw else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }

        let producerFileFallback = nonEmpty(primary.producerFileName)
            ?? nonEmpty(fileName(primary.producerFilePath))
            ?? "其他改动"
        let sourceLabel = nonEmpty(primary.siblingBranch)
            ?? nonEmpty(primary.siblingWorkspaceName)
            ?? nonEmpty(primary.producerAgentLabel)
            ?? producerFileFallback

        let deltaText = nonEmpty(primary.signatureDelta)
            ?? nonEmpty(primary.symbolName)
            ?? "导出接口"

        let resolvedConsumerName = nonEmpty(primary.consumerFileName)
            ?? nonEmpty(fileName(primary.consumerFilePath))
            ?? "调用方"
        let consumerLoc: String = {
            if let line = primary.consumerLine, line > 0 {
                return "\(resolvedConsumerName):\(line)"
            }
            return resolvedConsumerName
        }()

        let base = "接口契约冲突 · \(sourceLabel) 改动 \(deltaText)，影响 \(consumerLoc)"
        if conflicts.count > 1 {
            return "\(base)（共 \(conflicts.count) 处）"
        }
        return base
    }

    var body: some View {
        if let primary = conflicts.first {
            let summary = Self.summaryText(for: conflicts)
            let trimmedPrompt = primary.syncPrompt.trimmingCharacters(in: .whitespacesAndNewlines)

            HStack(alignment: .center, spacing: 6) {
                Image(systemName: "bolt.trianglebadge.exclamationmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)

                Text(summary)
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(summary)

                if let onCopySyncPrompt, !trimmedPrompt.isEmpty {
                    Button {
                        onCopySyncPrompt(trimmedPrompt)
                    } label: {
                        Text("复制同步")
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(PulsePalette.amber)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(PulsePalette.amber.opacity(0.14))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("复制接口变更同步提示给对应 AI")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(PulsePalette.amber.opacity(0.08))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(PulsePalette.amber.opacity(0.24), lineWidth: 1)
            )
        }
    }
}

/// v1.1 三秒交付质检单条：结论图标 + 一行交付凭据 + 紧凑验收闭环操作栏（看 Diff / 复制追问 / 交接包 / 已知晓）。
struct DeliveryReceiptStrip: View {
    let receipt: DeliveryReceipt?
    var handoffSummary: String? = nil
    var lineDelta: (added: Int, removed: Int)? = nil
    var changedFileCount: Int = 1
    var isNonCodeOnly: Bool = false
    var isConfigOnly: Bool = false
    var isDiffActive: Bool = false
    var onToggleDiff: (() -> Void)? = nil
    var onCopyFollowUp: (String) -> Void
    var followUpActionLabel: String = "复制追问"
    var followUpActionIcon: String = ""
    var followUpActionHelp: String? = nil
    var onCopyHandoff: ((String) -> Void)? = nil
    var onAcknowledge: (() -> Void)? = nil
    var hasSilentRisk: Bool = false
    var hasHighSilentRisk: Bool = false
    var hasSubstantiveSilentRisk: Bool = false
    var riskFixLabel: String? = nil
    var onRiskFix: (() -> Void)? = nil
    var checkpoint: WaveCheckpointInfo? = nil
    var isCheckpointBusy: Bool = false
    var onRollbackCheckpoint: (() -> Void)? = nil
    var onUndoRollback: (() -> Void)? = nil
    var flightAnchors: [FlightAnchorEntry] = []
    var onOpenRollbackOptions: (() -> Void)? = nil
    var onRollbackToAnchor: ((FlightAnchorEntry, Bool) -> Void)? = nil
    var onPreviewAnchorDiff: ((FlightAnchorEntry) -> Void)? = nil
    var onConfirmingRollbackChange: ((Bool) -> Void)? = nil
    var incompletePlanHeadline: String? = nil
    var incompletePlanDetail: String? = nil
    var incompletePlanFollowUpPrompt: String? = nil
    var incompletePlanHasFailed: Bool = false
    var incompletePlanIsGateViolated: Bool = false
    var onWaiveChecklist: (() -> Void)? = nil
    var embeddedInHeader: Bool = false
    var headerDurationText: String? = nil
    var headerTrailingView: AnyView? = nil

    @State private var isConfirmingRollback = false
    @State private var isMoreActionsExpanded = false
    @State private var selectedRollbackAnchorId: String? = nil

    init(
        receipt: DeliveryReceipt?,
        handoffSummary: String? = nil,
        lineDelta: (added: Int, removed: Int)? = nil,
        changedFileCount: Int = 1,
        isNonCodeOnly: Bool = false,
        isConfigOnly: Bool = false,
        isDiffActive: Bool = false,
        onToggleDiff: (() -> Void)? = nil,
        onCopyFollowUp: @escaping (String) -> Void,
        followUpActionLabel: String = "复制追问",
        followUpActionIcon: String = "",
        followUpActionHelp: String? = nil,
        onCopyHandoff: ((String) -> Void)? = nil,
        onAcknowledge: (() -> Void)? = nil,
        hasSilentRisk: Bool = false,
        hasHighSilentRisk: Bool = false,
        hasSubstantiveSilentRisk: Bool = false,
        riskFixLabel: String? = nil,
        onRiskFix: (() -> Void)? = nil,
        checkpoint: WaveCheckpointInfo? = nil,
        isCheckpointBusy: Bool = false,
        onRollbackCheckpoint: (() -> Void)? = nil,
        onUndoRollback: (() -> Void)? = nil,
        flightAnchors: [FlightAnchorEntry] = [],
        onOpenRollbackOptions: (() -> Void)? = nil,
        onRollbackToAnchor: ((FlightAnchorEntry, Bool) -> Void)? = nil,
        onPreviewAnchorDiff: ((FlightAnchorEntry) -> Void)? = nil,
        onConfirmingRollbackChange: ((Bool) -> Void)? = nil,
        incompletePlanHeadline: String? = nil,
        incompletePlanDetail: String? = nil,
        incompletePlanFollowUpPrompt: String? = nil,
        incompletePlanHasFailed: Bool = false,
        incompletePlanIsGateViolated: Bool = false,
        onWaiveChecklist: (() -> Void)? = nil,
        embeddedInHeader: Bool = false,
        headerDurationText: String? = nil,
        headerTrailingView: AnyView? = nil
    ) {
        self.receipt = receipt
        self.handoffSummary = handoffSummary
        self.lineDelta = lineDelta
        self.changedFileCount = changedFileCount
        self.isNonCodeOnly = isNonCodeOnly
        self.isConfigOnly = isConfigOnly
        self.isDiffActive = isDiffActive
        self.onToggleDiff = onToggleDiff
        self.onCopyFollowUp = onCopyFollowUp
        self.followUpActionLabel = followUpActionLabel
        self.followUpActionIcon = followUpActionIcon
        self.followUpActionHelp = followUpActionHelp
        self.onCopyHandoff = onCopyHandoff
        self.onAcknowledge = onAcknowledge
        self.hasSilentRisk = hasSilentRisk
        self.hasHighSilentRisk = hasHighSilentRisk
        self.hasSubstantiveSilentRisk = hasSubstantiveSilentRisk
        self.riskFixLabel = riskFixLabel
        self.onRiskFix = onRiskFix
        self.checkpoint = checkpoint
        self.isCheckpointBusy = isCheckpointBusy
        self.onRollbackCheckpoint = onRollbackCheckpoint
        self.onUndoRollback = onUndoRollback
        self.flightAnchors = flightAnchors
        self.onOpenRollbackOptions = onOpenRollbackOptions
        self.onRollbackToAnchor = onRollbackToAnchor
        self.onPreviewAnchorDiff = onPreviewAnchorDiff
        self.onConfirmingRollbackChange = onConfirmingRollbackChange
        self.incompletePlanHeadline = incompletePlanHeadline
        self.incompletePlanDetail = incompletePlanDetail
        self.incompletePlanFollowUpPrompt = incompletePlanFollowUpPrompt
        self.incompletePlanHasFailed = incompletePlanHasFailed
        self.incompletePlanIsGateViolated = incompletePlanIsGateViolated
        self.onWaiveChecklist = onWaiveChecklist
        self.embeddedInHeader = embeddedInHeader
        self.headerDurationText = headerDurationText
        self.headerTrailingView = headerTrailingView
    }

    private var trimmedIncompletePlanHeadline: String? {
        guard let raw = incompletePlanHeadline?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var trimmedIncompletePlanDetail: String? {
        guard let raw = incompletePlanDetail?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var hasIncompletePlan: Bool {
        trimmedIncompletePlanHeadline != nil
    }

    private var hasHigherPriorityDeliveryWarning: Bool {
        receipt?.isFailingExit == true
            || receipt?.isUnverifiedMutation == true
            || receipt?.hasUncoveredStacks == true
            || hasHighSilentRisk
            || hasSubstantiveSilentRisk
    }

    private var isGentleWarn: Bool {
        if hasIncompletePlan && !incompletePlanHasFailed && !incompletePlanIsGateViolated && !hasHigherPriorityDeliveryWarning {
            return true
        }
        guard let receipt else { return false }
        return !receipt.isFailingExit && !receipt.isVerifiedPass && !hasHighSilentRisk
            && (receipt.isUnverifiedMutation || receipt.hasUncoveredStacks)
    }

    private var isRiskyDelivery: Bool {
        receipt?.isFailingExit == true
            || receipt?.isUnverifiedMutation == true
            || receipt?.hasUncoveredStacks == true
            || hasSilentRisk
            || hasHighSilentRisk
            || hasSubstantiveSilentRisk
            || hasIncompletePlan
    }

    private var canUndoRollback: Bool {
        checkpoint?.status == .rolledBack
            && checkpoint?.canUndoRollback == true
            && onUndoRollback != nil
    }

    private var canRollback: Bool {
        guard let checkpoint else { return false }
        return (checkpoint.status == .ready || checkpoint.status == .undone)
            && checkpoint.rollbackFileCount > 0
            && onRollbackCheckpoint != nil
    }

    private var selectableFlightAnchors: [FlightAnchorEntry] {
        WaveFlightRecorderPresentation.distinctSelectableAnchors(from: flightAnchors, maxCount: 5)
    }

    private var activeSelectedAnchor: FlightAnchorEntry? {
        let anchors = selectableFlightAnchors
        guard anchors.count >= 2 else { return nil }
        if let selectedId = selectedRollbackAnchorId,
           let matched = anchors.first(where: { $0.checkpointId == selectedId }) {
            return matched
        }
        if let waveStartAnchor = anchors.last(where: { $0.anchorKind == .waveStart }) {
            return waveStartAnchor
        }
        if let currentCheckpointId = checkpoint?.checkpointId,
           let matchedCheckpoint = anchors.first(where: { $0.checkpointId == currentCheckpointId }) {
            return matchedCheckpoint
        }
        return anchors.last
    }

    private func previewTargetAnchor(for cp: WaveCheckpointInfo) -> FlightAnchorEntry? {
        if let selected = activeSelectedAnchor {
            return selected
        }
        if let onlyAnchor = selectableFlightAnchors.first {
            return onlyAnchor
        }
        let trimmedId = cp.checkpointId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty else { return nil }
        return FlightAnchorEntry(
            checkpointId: trimmedId,
            waveId: cp.waveId,
            anchorKind: cp.latestAnchorKind ?? .waveStart,
            label: cp.latestAnchorLabel ?? "本轮动手前",
            capturedAt: cp.capturedAt,
            treeSha: ""
        )
    }

    private var rolledBackStatusNote: String? {
        guard checkpoint?.status == .rolledBack,
              let summary = checkpoint?.lastActionSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
              !summary.isEmpty else {
            return nil
        }
        return summary
    }

    private var tint: Color {
        if receipt?.isFailingExit == true
            || hasHighSilentRisk
            || (hasIncompletePlan && incompletePlanHasFailed) {
            return PulsePalette.coral
        }
        if receipt?.isUnverifiedMutation == true
            || receipt?.hasUncoveredStacks == true
            || hasSubstantiveSilentRisk
            || hasIncompletePlan {
            return PulsePalette.warn
        }
        if receipt?.isVerifiedPass == true {
            return PulsePalette.emerald
        }
        return PulsePalette.secondaryText
    }

    private var icon: String {
        if receipt?.isFailingExit == true { return "xmark.octagon.fill" }
        if hasHighSilentRisk { return "exclamationmark.shield.fill" }
        if receipt?.isSandboxBlocked == true { return "lock.shield.fill" }
        if hasSubstantiveSilentRisk && receipt?.isVerifiedPass == true {
            return "exclamationmark.triangle.fill"
        }
        if receipt?.isUnverifiedMutation == true || receipt?.hasUncoveredStacks == true {
            return "clock.badge.questionmark"
        }
        if hasSubstantiveSilentRisk { return "exclamationmark.triangle.fill" }
        if receipt?.isVerifiedPass == true { return "checkmark.seal.fill" }
        guard receipt != nil else {
            if checkpoint?.status == .rolledBack { return "arrow.uturn.backward.circle.fill" }
            return "doc.text.fill"
        }
        return "info.circle.fill"
    }

    private var effectiveIsNonCodeOnly: Bool {
        isNonCodeOnly || receipt?.isNonCodeOnlyMutation == true
    }

    private var summaryText: String {
        if !hasHigherPriorityDeliveryWarning, let planHeadline = trimmedIncompletePlanHeadline {
            return planHeadline
        }
        return Self.formatSummaryText(
            receipt: receipt,
            checkpoint: checkpoint,
            changedFileCount: changedFileCount,
            isNonCodeOnly: effectiveIsNonCodeOnly,
            isConfigOnly: isConfigOnly,
            embeddedInHeader: embeddedInHeader
        )
    }

    static func formatSummaryText(
        receipt: DeliveryReceipt?,
        checkpoint: WaveCheckpointInfo? = nil,
        changedFileCount: Int = 1,
        isNonCodeOnly: Bool = false,
        isConfigOnly: Bool = false,
        embeddedInHeader: Bool = false
    ) -> String {
        let effectiveNonCodeOnly = isNonCodeOnly || receipt?.isNonCodeOnlyMutation == true
        if let receipt {
            let trimmed = receipt.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            if effectiveNonCodeOnly {
                if !trimmed.isEmpty {
                    return Self.compactReceiptSummary(trimmed, forEmbeddedHeader: embeddedInHeader)
                }
                let count = max(1, receipt.mutatedNonCodeFiles ?? changedFileCount)
                return "已更新 \(count) 数据/配置文件 · 无需编译验证"
            }
            if !trimmed.isEmpty {
                let compacted = Self.compactReceiptSummary(trimmed, forEmbeddedHeader: embeddedInHeader)
                return Self.appendMixedNonCodeAnnotationIfNeeded(compacted, receipt: receipt)
            }
            if receipt.mutatedSourceFiles > 0,
               let nonCode = receipt.mutatedNonCodeFiles,
               nonCode > 0 {
                return "改 \(receipt.mutatedSourceFiles) 源码（另改 \(nonCode) 数据/文档）"
            }
        }
        if effectiveNonCodeOnly {
            let count = max(1, changedFileCount)
            return "已更新 \(count) 数据/配置文件 · 无需编译验证"
        }
        if isConfigOnly {
            let count = max(1, changedFileCount)
            return "已完成本轮配置与文件改动（\(count) 文件）"
        }
        if let checkpoint {
            if checkpoint.status == .rolledBack {
                let actionSummary = checkpoint.lastActionSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return actionSummary.isEmpty ? "已撤销本轮改动" : actionSummary
            }
            if checkpoint.rollbackFileCount > 0 {
                return "本轮改动 \(checkpoint.rollbackFileCount) 个文件"
            }
        }
        return "已完成本轮改动"
    }

    /// 混合改动波次账目守恒：当同时改动源码与数据/文档但摘要未写明非源码数量时，补充附属标注。
    private static func appendMixedNonCodeAnnotationIfNeeded(
        _ text: String,
        receipt: DeliveryReceipt
    ) -> String {
        let sourceCount = receipt.mutatedSourceFiles
        guard sourceCount > 0,
              let nonCodeCount = receipt.mutatedNonCodeFiles,
              nonCodeCount > 0 else {
            return text
        }
        if text.contains("数据/文档") || text.contains("非源码") || text.contains("另改") {
            return text
        }
        let annotation = "（另改 \(nonCodeCount) 数据/文档）"
        let prefixCandidates = [
            "改 \(sourceCount) 源码",
            "改 \(sourceCount) 个文件",
            "改 \(sourceCount) 文件",
        ]
        for candidate in prefixCandidates {
            if let range = text.range(of: candidate) {
                return text.replacingCharacters(in: range, with: "改 \(sourceCount) 源码\(annotation)")
            }
        }
        if let sepRange = text.range(of: " · ") {
            return text.replacingCharacters(in: sepRange, with: "\(annotation) · ")
        }
        return "\(text)\(annotation)"
    }

    private var fullSummaryHelpText: String? {
        guard let raw = receipt?.summary.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              raw != summaryText else {
            return nil
        }
        return raw
    }

    private static func compactReceiptSummary(_ raw: String, forEmbeddedHeader: Bool = false) -> String {
        var text = raw
            .replacingOccurrences(of: "Git 检测到源码改动但未跑编译/测试", with: "未跑编译/测试")
            .replacingOccurrences(of: "末次改动后未跑编译/测试", with: "未跑编译/测试")
            .replacingOccurrences(of: "校验因沙箱受限中断（待放行重跑）", with: "沙箱受限 · 待放行重跑")
            .replacingOccurrences(of: "处高风险隐患待复核", with: "处高危隐患")
            .replacingOccurrences(of: "处高危静默风险", with: "处高危隐患")
            .replacingOccurrences(of: "处静默风险待复核", with: "处代码隐患")
            .replacingOccurrences(of: "含 ", with: "")
        // 当摘要已经写明「未跑编译/测试」或「沙箱受限」且开头已有「改 N 文件」时，
        // 去掉末尾重复的「· N 个文件待验证 / 待沙箱外重跑」，避免同一数字念两遍。
        if text.contains("未跑编译/测试") || text.contains("沙箱受限") {
            text = text.replacingOccurrences(
                of: #"\s*·\s*\d+\s*个文件(?:待验证|待沙箱外重跑)$"#,
                with: "",
                options: .regularExpression
            )
        }
        if forEmbeddedHeader {
            text = Self.collapseVerboseMissingVerificationClause(in: text)
        }
        return text
    }

    /// 头部单行模式压缩「缺少项目验收: A、B」冗长工作流名，避免头部折成 3 行并与下方验收条重复。
    private static func collapseVerboseMissingVerificationClause(in text: String) -> String {
        let pattern = #"缺少项目验收[:：]\s*([^·]+)"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let fullRange = Range(match.range, in: text),
              let detailRange = Range(match.range(at: 1), in: text) else {
            return text
        }
        let detail = String(text[detailRange]).trimmingCharacters(in: .whitespacesAndNewlines)
        let items = detail
            .split(whereSeparator: { $0 == "、" || $0 == "," || $0 == "，" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let replacement = items.count > 1 ? "缺 \(items.count) 项验收" : "缺项目验收"
        return text.replacingCharacters(in: fullRange, with: replacement)
    }

    private var summaryHasLineDelta: Bool {
        summaryText.range(of: #"[+-]\d+"#, options: .regularExpression) != nil
    }

    private var followUpPrompt: String? {
        if !(effectiveIsNonCodeOnly && !hasHighSilentRisk && !hasSubstantiveSilentRisk),
           let receipt,
           receipt.isUnverifiedMutation || receipt.isFailingExit || receipt.hasUncoveredStacks,
           let prompt = receipt.followUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
           !prompt.isEmpty {
            return prompt
        }
        if hasIncompletePlan,
           let planPrompt = incompletePlanFollowUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
           !planPrompt.isEmpty {
            return planPrompt
        }
        return nil
    }

    private var trimmedHandoff: String? {
        guard let raw = handoffSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var trimmedRiskFixLabel: String? {
        guard let raw = riskFixLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private var canRiskFix: Bool {
        trimmedRiskFixLabel != nil && onRiskFix != nil
    }

    private var hasPrimaryActionButton: Bool {
        canRiskFix || followUpPrompt != nil
    }

    private var canHandoff: Bool {
        trimmedHandoff != nil && onCopyHandoff != nil
    }

    private var canWaiveChecklist: Bool {
        hasIncompletePlan && onWaiveChecklist != nil
    }

    private var canShowRollbackInRow: Bool {
        !canUndoRollback && canRollback
    }

    private var overflowActionCount: Int {
        (canHandoff ? 1 : 0)
            + (canShowRollbackInRow ? 1 : 0)
            + (canWaiveChecklist ? 1 : 0)
    }

    private var directActionCount: Int {
        (hasPrimaryActionButton ? 1 : 0)
            + (onToggleDiff != nil ? 1 : 0)
            + (canUndoRollback ? 1 : 0)
    }

    private var shouldFoldOverflowActions: Bool {
        guard overflowActionCount > 0 else { return false }
        return (hasPrimaryActionButton && overflowActionCount >= 1)
            || canWaiveChecklist
            || (directActionCount + overflowActionCount > 3)
    }

    private var hasAnyActionButton: Bool {
        onToggleDiff != nil
            || hasPrimaryActionButton
            || canWaiveChecklist
            || canHandoff
            || canRollback
            || canUndoRollback
    }

    @ViewBuilder
    private var lineDeltaBadges: some View {
        if let delta = lineDelta, !summaryHasLineDelta {
            HStack(alignment: .center, spacing: 4) {
                if let added = LineDeltaText.added(delta.added) {
                    Text(added)
                        .font(NotchTypography.rowSecondaryMonoStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.emerald)
                        .fixedSize()
                }
                if let removed = LineDeltaText.removed(delta.removed) {
                    Text(removed)
                        .font(NotchTypography.rowSecondaryMonoStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.coral)
                        .fixedSize()
                }
            }
        }
    }

    private var hasInlineLineDelta: Bool {
        lineDelta != nil && !summaryHasLineDelta
    }

    enum DeliveryLeadingGlyphKind: Equatable {
        case warning
        case checkmark
        case fileDiff
    }

    static func resolveLeadingGlyphKind(
        receipt: DeliveryReceipt?,
        hasHighSilentRisk: Bool,
        hasSubstantiveSilentRisk: Bool,
        isRiskyDelivery: Bool
    ) -> DeliveryLeadingGlyphKind {
        if receipt?.isFailingExit == true || hasHighSilentRisk || isRiskyDelivery {
            return .warning
        }
        if receipt?.isVerifiedPass == true && !hasHighSilentRisk && !hasSubstantiveSilentRisk {
            return .checkmark
        }
        return .fileDiff
    }

    @ViewBuilder
    private var summaryLeadingGlyph: some View {
        switch Self.resolveLeadingGlyphKind(
            receipt: receipt,
            hasHighSilentRisk: hasHighSilentRisk,
            hasSubstantiveSilentRisk: hasSubstantiveSilentRisk,
            isRiskyDelivery: isRiskyDelivery
        ) {
        case .warning:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(tint)
        case .checkmark:
            Image(systemName: "checkmark")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(tint)
        case .fileDiff:
            VigilFileDiffIcon(
                size: 12.5,
                color: effectiveIsNonCodeOnly ? PulsePalette.secondaryText : PulsePalette.bodyText
            )
        }
    }

    @ViewBuilder
    private func summaryRow(singleLine: Bool, includeDelta: Bool = true) -> some View {
        let textColor = (effectiveIsNonCodeOnly && !isRiskyDelivery)
            ? PulsePalette.secondaryText
            : Color.white.opacity(singleLine ? 0.88 : 0.86)
        HStack(alignment: singleLine ? .center : .top, spacing: 6) {
            summaryLeadingGlyph
                .padding(.top, singleLine ? 0 : 2)

            if singleLine {
                Text(summaryText)
                    .font(NotchTypography.rowPrimary)
                    .monospacedDigit()
                    .foregroundStyle(textColor)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: includeDelta, vertical: true)

                if includeDelta {
                    lineDeltaBadges
                }
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    Text(summaryText)
                        .font(NotchTypography.rowPrimary)
                        .monospacedDigit()
                        .lineSpacing(2)
                        .foregroundStyle(textColor)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)

                    if includeDelta && hasInlineLineDelta {
                        lineDeltaBadges
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    var body: some View {
        let stripCard = VStack(alignment: .leading, spacing: embeddedInHeader ? 4 : 6) {
            if embeddedInHeader {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .center, spacing: 8) {
                        ViewThatFits(in: .horizontal) {
                            summaryRow(singleLine: true, includeDelta: true)
                            summaryRow(singleLine: true, includeDelta: false)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .help(fullSummaryHelpText ?? summaryText)

                        HStack(alignment: .center, spacing: 6) {
                            if let duration = headerDurationText, !duration.isEmpty {
                                Text(duration)
                                    .font(NotchTypography.rowSecondaryMono)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.metaText)
                                    .fixedSize()
                            }
                            if let trailing = headerTrailingView {
                                trailing
                            }
                        }
                        .fixedSize()
                        .layoutPriority(2)
                    }

                    if hasAnyActionButton {
                        if shouldFoldOverflowActions {
                            ViewThatFits(in: .horizontal) {
                                HStack(alignment: .center, spacing: 6) {
                                    actionButtonsRow
                                    ReceiptInlineOverflowDrawer(isExpanded: isMoreActionsExpanded) {
                                        overflowInlineSeparator
                                        overflowActionButtons
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(alignment: .center, spacing: 6) {
                                        actionButtonsRow
                                        Spacer(minLength: 0)
                                    }
                                    if isMoreActionsExpanded {
                                        overflowActionsTray
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } else {
                            HStack(alignment: .center, spacing: 6) {
                                actionButtonsRow
                                Spacer(minLength: 0)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Group {
                    VStack(alignment: .leading, spacing: 4) {
                        if hasAnyActionButton {
                            HStack(alignment: .center, spacing: 10) {
                                ViewThatFits(in: .horizontal) {
                                    summaryRow(singleLine: true, includeDelta: true)
                                    summaryRow(singleLine: false, includeDelta: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                HStack(alignment: .center, spacing: 6) {
                                    actionButtonsRow
                                }
                                .fixedSize()
                                .layoutPriority(1)
                            }
                        } else {
                            ViewThatFits(in: .horizontal) {
                                summaryRow(singleLine: true, includeDelta: true)
                                summaryRow(singleLine: false, includeDelta: true)
                            }
                        }

                        if !hasHigherPriorityDeliveryWarning, let detail = trimmedIncompletePlanDetail {
                            Text(detail)
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(2)
                                .truncationMode(.tail)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.leading, 16)
                                .help(detail)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(
                            (receipt?.isFailingExit == true || hasHighSilentRisk)
                                ? tint.opacity(0.075)
                                : (isRiskyDelivery ? PulsePalette.silkElevatedFill : PulsePalette.silkSubFill)
                        )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(
                            (receipt?.isFailingExit == true || hasHighSilentRisk)
                                ? tint.opacity(0.24)
                                : (isRiskyDelivery ? tint.opacity(0.18) : Color.white.opacity(0.08)),
                            lineWidth: 0.5
                        )
                )
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if !embeddedInHeader && shouldFoldOverflowActions && isMoreActionsExpanded {
                overflowActionsTray
            }

            if receipt != nil, let note = rolledBackStatusNote {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.uturn.backward.circle")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(PulsePalette.amber)
                    Text(note)
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .padding(.horizontal, 4)
            }

            if isConfirmingRollback, canRollback, let cp = checkpoint {
                rollbackConfirmStrip(cp)
            }
        }
        .onChange(of: checkpoint?.checkpointId) { _, _ in
            isConfirmingRollback = false
            isMoreActionsExpanded = false
            selectedRollbackAnchorId = nil
        }
        .onChange(of: checkpoint?.status) { _, _ in
            isConfirmingRollback = false
            isMoreActionsExpanded = false
            selectedRollbackAnchorId = nil
        }

        if receipt?.gitReconciled == true {
            stripCard.help("已与本地 Git 工作区只读核验")
        } else {
            stripCard
        }
    }

    @ViewBuilder
    private var actionButtonsRow: some View {
        if let label = trimmedRiskFixLabel, let onRiskFix {
            riskFixButton(label: label, action: onRiskFix)
        } else if let prompt = followUpPrompt {
            followUpCopyButton(prompt)
        }
        if let onToggleDiff {
            diffToggleButton(action: onToggleDiff)
        }
        if canUndoRollback {
            undoRollbackButton()
        }
        if shouldFoldOverflowActions {
            ReceiptMoreActionsButton(
                isActive: isMoreActionsExpanded || isConfirmingRollback,
                isExpanded: isMoreActionsExpanded
            ) {
                isMoreActionsExpanded.toggle()
            }
        } else {
            if let handoff = trimmedHandoff, let onCopyHandoff {
                handoffCopyButton(handoff, action: onCopyHandoff)
            }
            if canShowRollbackInRow {
                rollbackButton()
            }
            if canWaiveChecklist, let onWaiveChecklist {
                waiveChecklistButton(action: onWaiveChecklist)
            }
        }
    }

    private var overflowInlineSeparator: some View {
        Rectangle()
            .fill(Color.white.opacity(0.12))
            .frame(width: 1, height: 12)
            .padding(.horizontal, 1)
    }

    @ViewBuilder
    private var overflowActionButtons: some View {
        if let handoff = trimmedHandoff, let onCopyHandoff {
            handoffCopyButton(handoff) { value in
                isMoreActionsExpanded = false
                onCopyHandoff(value)
            }
        }
        if canShowRollbackInRow {
            rollbackButton(closesOverflowOnTap: true)
        }
        if canWaiveChecklist, let onWaiveChecklist {
            waiveChecklistButton {
                isMoreActionsExpanded = false
                onWaiveChecklist()
            }
        }
    }

    private var overflowActionsTray: some View {
        HStack(alignment: .center, spacing: 6) {
            overflowActionButtons
            Spacer(minLength: 0)
        }
        .padding(.top, 2)
    }

    private func waiveChecklistButton(action: @escaping () -> Void) -> some View {
        ReceiptGhostActionButton(
            icon: nil,
            iconSize: 9,
            title: "忽略清单提醒",
            foreground: Color.white.opacity(0.76),
            hoverForeground: Color.white.opacity(0.94),
            defaultFill: Color.white.opacity(0.05),
            hoverFill: Color.white.opacity(0.10),
            strokeColor: Color.white.opacity(0.09),
            helpText: "忽略这些未完项提醒，消除提示且后续停机不再打回",
            action: action
        )
    }

    private func riskFixButton(label: String, action: @escaping () -> Void) -> some View {
        let buttonTint = hasHighSilentRisk ? PulsePalette.coral : PulsePalette.amber
        let isCommentAction = label.contains("发评论") || label.contains("评论") || label.contains("打回") || label.contains("回评")
        let iconName: String? = isCommentAction ? "arrow.uturn.forward" : nil
        return ReceiptGhostActionButton(
            icon: iconName,
            iconSize: 9,
            title: label,
            foreground: buttonTint,
            hoverForeground: buttonTint,
            defaultFill: buttonTint.opacity(0.14),
            hoverFill: buttonTint.opacity(0.22),
            strokeColor: buttonTint.opacity(0.32),
            horizontalPadding: 10,
            helpText: isCommentAction ? "带入修复与验收清单并展开评论框，发送后将公开发表到外部任务工单并唤醒 AI 重跑" : "复制本轮问题修复与验收指令，直接粘贴给 Agent 执行",
            action: action
        )
    }

    private func rollbackButton(closesOverflowOnTap: Bool = false) -> some View {
        let isConfirming = isConfirmingRollback
        let title = isConfirming ? "收起撤销" : "撤销改动…"
        let foreground = isConfirming ? Color.white.opacity(0.88) : Color.white.opacity(0.76)
        let hoverForeground = isConfirming ? Color.white.opacity(0.96) : PulsePalette.amber
        let defaultFill = isConfirming ? Color.white.opacity(0.09) : Color.white.opacity(0.05)
        let hoverFill = isConfirming ? Color.white.opacity(0.13) : Color.white.opacity(0.10)
        let strokeColor = isConfirming ? Color.white.opacity(0.14) : Color.white.opacity(0.09)

        return ReceiptGhostActionButton(
            icon: nil,
            iconSize: 9,
            title: title,
            foreground: foreground,
            hoverForeground: hoverForeground,
            defaultFill: defaultFill,
            hoverFill: hoverFill,
            strokeColor: strokeColor,
            isLoading: isCheckpointBusy,
            isDisabled: isCheckpointBusy,
            helpText: isConfirming ? "收起撤销确认" : "仅撤销本轮改动，不影响其他修改"
        ) {
            if closesOverflowOnTap {
                isMoreActionsExpanded = false
            }
            let nextConfirming = !isConfirmingRollback
            isConfirmingRollback = nextConfirming
            onConfirmingRollbackChange?(nextConfirming)
            if nextConfirming {
                selectedRollbackAnchorId = nil
                onOpenRollbackOptions?()
            }
        }
    }

    private func undoRollbackButton() -> some View {
        ReceiptGhostActionButton(
            icon: nil,
            iconSize: 9,
            title: "还原撤销",
            foreground: PulsePalette.amber,
            hoverForeground: PulsePalette.amber,
            defaultFill: PulsePalette.amber.opacity(0.14),
            hoverFill: PulsePalette.amber.opacity(0.22),
            strokeColor: PulsePalette.amber.opacity(0.32),
            horizontalPadding: 10,
            isLoading: isCheckpointBusy,
            isDisabled: isCheckpointBusy,
            helpText: "还原刚刚撤销的本轮改动"
        ) {
            onUndoRollback?()
        }
    }

    private func rollbackConfirmStrip(_ cp: WaveCheckpointInfo) -> some View {
        let previewFiles = cp.rollbackFiles.prefix(3).map { path in
            (path as NSString).lastPathComponent
        }.filter { !$0.isEmpty }
        let totalCount = max(cp.rollbackFileCount, cp.rollbackFiles.count)
        let previewText: String? = if previewFiles.isEmpty {
            nil
        } else if totalCount > previewFiles.count {
            "\(previewFiles.joined(separator: " · ")) 等 \(totalCount) 个文件"
        } else {
            previewFiles.joined(separator: " · ")
        }
        let confirmTint = receipt?.isFailingExit == true ? PulsePalette.coral : PulsePalette.amber
        let selectableAnchors = selectableFlightAnchors
        let showMultiAnchorSelector = selectableAnchors.count >= 2 && onRollbackToAnchor != nil
        let selectedAnchor = showMultiAnchorSelector ? activeSelectedAnchor : nil
        let previewAnchor = previewTargetAnchor(for: cp)

        return VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: previewText == nil ? .center : .top, spacing: 8) {
                Image(systemName: "arrow.uturn.backward")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(confirmTint.opacity(0.9))
                    .frame(width: 20, height: 20)
                    .background(
                        Circle()
                            .fill(confirmTint.opacity(0.12))
                    )
                    .padding(.top, previewText == nil ? 0 : 1)

                VStack(alignment: .leading, spacing: 3) {
                    Text("仅撤销本轮改动的 \(totalCount) 个文件")
                        .font(NotchTypography.rowPrimaryStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)

                    if let previewText {
                        Text(previewText)
                            .font(NotchTypography.rowSecondaryMono)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let previewAnchor, let onPreviewAnchorDiff {
                    RollbackInlineDiffButton(
                        title: "看 Diff",
                        helpText: "在独立窗口预览回退到此时间点将恢复的文件差异"
                    ) {
                        onPreviewAnchorDiff(previewAnchor)
                    }
                }
            }

            if showMultiAnchorSelector {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(selectableAnchors) { anchor in
                        let isSelected = selectedAnchor?.checkpointId == anchor.checkpointId
                        RollbackAnchorOptionRow(
                            anchor: anchor,
                            isSelected: isSelected,
                            accentColor: confirmTint
                        ) {
                            selectedRollbackAnchorId = anchor.checkpointId
                        }
                    }
                }
            }

            Rectangle()
                .fill(Color.white.opacity(0.06))
                .frame(height: 0.5)

            HStack(alignment: .center, spacing: 6) {
                Text(cp.isPostMutationBaseline ? "快照拍于首改后 · 早期改动可能保留" : "不影响其他修改 · 撤销后可随时还原")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(cp.isPostMutationBaseline ? PulsePalette.warn.opacity(0.88) : PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                RollbackConfirmActionButton(
                    title: "取消",
                    font: NotchTypography.rowSecondary,
                    foreground: PulsePalette.secondaryText,
                    hoverForeground: PulsePalette.primaryText,
                    defaultFill: .clear,
                    hoverFill: Color.white.opacity(0.06),
                    strokeColor: nil,
                    hoverStrokeColor: nil,
                    horizontalPadding: 8
                ) {
                    isConfirmingRollback = false
                    onConfirmingRollbackChange?(false)
                }

                if let anchor = selectedAnchor {
                    RollbackConfirmActionButton(
                        title: "撤回并复制接力",
                        font: NotchTypography.rowSecondary,
                        foreground: PulsePalette.bodyText,
                        hoverForeground: PulsePalette.primaryText,
                        defaultFill: Color.white.opacity(0.06),
                        hoverFill: Color.white.opacity(0.10),
                        strokeColor: Color.white.opacity(0.09),
                        hoverStrokeColor: Color.white.opacity(0.14),
                        horizontalPadding: 9
                    ) {
                        isConfirmingRollback = false
                        onConfirmingRollbackChange?(false)
                        onRollbackToAnchor?(anchor, true)
                    }
                }

                RollbackConfirmActionButton(
                    title: "确认撤销",
                    font: NotchTypography.rowSecondaryStrong,
                    foreground: confirmTint,
                    hoverForeground: confirmTint,
                    defaultFill: confirmTint.opacity(0.18),
                    hoverFill: confirmTint.opacity(0.26),
                    strokeColor: confirmTint.opacity(0.30),
                    hoverStrokeColor: confirmTint.opacity(0.42),
                    horizontalPadding: 11
                ) {
                    isConfirmingRollback = false
                    onConfirmingRollbackChange?(false)
                    if let anchor = selectedAnchor {
                        onRollbackToAnchor?(anchor, false)
                    } else {
                        onRollbackCheckpoint?()
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.white.opacity(0.045))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color.white.opacity(0.09), lineWidth: 0.5)
        )
    }

    private func diffToggleButton(action: @escaping () -> Void) -> some View {
        let title = isDiffActive ? "收起 Diff" : "看 Diff"
        return VigilDiffActionButton(
            title: title,
            isActive: isDiffActive,
            isSecondary: hasPrimaryActionButton,
            helpText: isDiffActive ? "收起代码改动差异" : "在独立只读窗口查看本轮完整代码改动",
            action: action
        )
    }

    private func handoffCopyButton(_ handoff: String, action: @escaping (String) -> Void) -> some View {
        ReceiptGhostActionButton(
            icon: nil,
            iconSize: 9,
            title: "接力",
            foreground: Color.white.opacity(0.76),
            hoverForeground: Color.white.opacity(0.94),
            defaultFill: Color.white.opacity(0.05),
            hoverFill: Color.white.opacity(0.10),
            strokeColor: Color.white.opacity(0.09),
            helpText: "复制接力摘要供新会话粘贴，不会关闭当前窗口"
        ) {
            action(handoff)
        }
    }

    private func followUpCopyButton(_ prompt: String) -> some View {
        let resolvedHelp = followUpActionHelp
            ?? (receipt?.isSandboxBlocked == true
                ? "复制放行重跑指令，直接粘给 Agent 在沙箱外补跑校验"
                : "复制追问指令，直接粘给 Agent 补跑验证或修复报错")
        return ReceiptGhostActionButton(
            icon: followUpActionIcon.isEmpty ? nil : followUpActionIcon,
            iconSize: 9,
            title: followUpActionLabel,
            foreground: tint,
            hoverForeground: tint,
            defaultFill: tint.opacity(0.14),
            hoverFill: tint.opacity(0.22),
            strokeColor: tint.opacity(0.32),
            horizontalPadding: 10,
            helpText: resolvedHelp
        ) {
            onCopyFollowUp(prompt)
        }
    }
}

/// 纯横向抽屉滑出容器：利用 `Layout.animatableData` 同步驱动宽度展开与子视图横向平移，
/// 展开时从 `[···]` 右边缘向右滑出、收起时向左缩回，零高度跳动、零文字挤压、静置 0 CPU。
private struct HorizontalDrawerLayout: Layout {
    var progress: CGFloat

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        let ideal = subview.sizeThatFits(.unspecified)
        let clamped = min(1, max(0, progress))
        return CGSize(width: ideal.width * clamped, height: ideal.height)
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        guard let subview = subviews.first else { return }
        let ideal = subview.sizeThatFits(.unspecified)
        // 右边缘锚定 bounds.maxX，使内容如实体抽屉般从左侧 [···] 后方向右推拉
        let x = bounds.maxX - ideal.width
        subview.place(
            at: CGPoint(x: x, y: bounds.midY),
            anchor: .leading,
            proposal: ProposedViewSize(ideal)
        )
    }
}

private struct ReceiptInlineOverflowDrawer<Content: View>: View {
    let isExpanded: Bool
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let progress: CGFloat = isExpanded ? 1 : 0
        HorizontalDrawerLayout(progress: progress) {
            HStack(alignment: .center, spacing: 6) {
                content()
            }
            .frame(height: 24)
            .opacity(isExpanded ? 1 : 0)
        }
        .frame(height: 24)
        .clipped()
        .allowsHitTesting(isExpanded)
        .accessibilityHidden(!isExpanded)
        .animation(
            reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.84),
            value: isExpanded
        )
    }
}

private struct ReceiptMoreActionsButton: View {
    let isActive: Bool
    var isExpanded: Bool = false
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        let fillOpacity: Double = isActive ? (isHovered ? 0.17 : 0.13) : (isHovered ? 0.10 : 0.05)
        let strokeOpacity: Double = isActive ? (isHovered ? 0.30 : 0.24) : (isHovered ? 0.20 : 0.10)

        Button(action: action) {
            Image(systemName: isExpanded ? "chevron.left" : "ellipsis")
                .font(.system(size: isExpanded ? 10 : 11, weight: .semibold))
                .foregroundStyle(Color.white.opacity(isActive ? 0.94 : (isHovered ? 0.90 : 0.72)))
                .frame(width: 28, height: 24)
                .background(shape.fill(Color.white.opacity(fillOpacity)))
                .overlay(
                    shape.strokeBorder(Color.white.opacity(strokeOpacity), lineWidth: 0.75)
                )
                .contentShape(shape)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(NotchMotion.hover) {
                    isHovered = hovering
                }
            }
        }
        .accessibilityLabel(isExpanded ? "收起更多操作" : "更多操作")
        .help(isExpanded ? "收起更多操作" : "更多操作")
    }
}

private struct ReceiptGhostActionButton: View {
    var icon: String? = nil
    var iconSize: CGFloat = 9
    let title: String
    let foreground: Color
    var hoverForeground: Color? = nil
    var defaultFill: Color = .clear
    let hoverFill: Color
    var strokeColor: Color? = nil
    var horizontalPadding: CGFloat = 9
    var isLoading: Bool = false
    var isDisabled: Bool = false
    let helpText: String
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        let activeForeground = isHovered ? (hoverForeground ?? foreground) : foreground

        Button(action: action) {
            HStack(spacing: 4) {
                if isLoading {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.6)
                        .frame(width: iconSize, height: iconSize)
                } else if let icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: iconSize, weight: .semibold))
                }
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(activeForeground)
            .padding(.horizontal, horizontalPadding)
            .frame(height: 24)
            .background(shape.fill(isHovered ? hoverFill : defaultFill))
            .overlay(
                shape.strokeBorder(strokeColor ?? Color.clear, lineWidth: 0.75)
            )
            .contentShape(shape)
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isDisabled)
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

private struct RollbackInlineDiffButton: View {
    let title: String
    let helpText: String
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: "doc.text.magnifyingglass")
                    .font(.system(size: 10, weight: .medium))
                Text(title)
                    .font(NotchTypography.rowSecondary)
                    .lineLimit(1)
            }
            .foregroundStyle(Color.white.opacity(isHovered ? 0.94 : 0.72))
            .padding(.horizontal, 7)
            .frame(height: 22)
            .background(
                shape.fill(isHovered ? Color.white.opacity(0.06) : Color.clear)
            )
            .contentShape(shape)
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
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

private struct RollbackAnchorOptionRow: View {
    let anchor: FlightAnchorEntry
    let isSelected: Bool
    let accentColor: Color
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        let deltaText = WaveFlightRecorderPresentation.anchorCompactDeltaText(anchor)
        let fillColor: Color = if isSelected {
            Color.white.opacity(isHovered ? 0.09 : 0.07)
        } else {
            isHovered ? Color.white.opacity(0.04) : Color.clear
        }

        Button(action: action) {
            HStack(alignment: .center, spacing: 6) {
                Image(systemName: isSelected ? "largecircle.fill.circle" : "circle")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(isSelected ? accentColor : PulsePalette.secondaryText)
                    .frame(width: 12, alignment: .center)

                Text(WaveFlightRecorderPresentation.formatShortTime(anchor.capturedAt))
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(isSelected ? PulsePalette.bodyText : PulsePalette.metaText)
                    .fixedSize()

                Text(WaveFlightRecorderPresentation.anchorDisplayTitle(anchor))
                    .font(isSelected ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 6)

                if let deltaText {
                    Text(deltaText)
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(shape.fill(fillColor))
            .overlay(
                shape.strokeBorder(
                    isSelected ? Color.white.opacity(0.14) : Color.clear,
                    lineWidth: 0.5
                )
            )
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(NotchMotion.hover) {
                    isHovered = hovering
                }
            }
        }
    }
}

private struct RollbackConfirmActionButton: View {
    let title: String
    let font: Font
    let foreground: Color
    let hoverForeground: Color
    let defaultFill: Color
    let hoverFill: Color
    let strokeColor: Color?
    let hoverStrokeColor: Color?
    var horizontalPadding: CGFloat = 10
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        let activeStroke = (isHovered ? hoverStrokeColor : strokeColor) ?? Color.clear

        Button(action: action) {
            Text(title)
                .font(font)
                .foregroundStyle(isHovered ? hoverForeground : foreground)
                .lineLimit(1)
                .padding(.horizontal, horizontalPadding)
                .frame(height: 24)
                .background(shape.fill(isHovered ? hoverFill : defaultFill))
                .overlay(shape.strokeBorder(activeStroke, lineWidth: 0.5))
                .contentShape(shape)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .fixedSize()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(NotchMotion.hover) {
                    isHovered = hovering
                }
            }
        }
    }
}

/// 统一「看 Diff」胶囊徽标（供外层已是 Button 的整行摘要条如审批卡复用，避免 Button 嵌套 Button）。
/// 默认天蓝色主态；当同行已有高优先级主操作（如修复指令）时传 `isSecondary: true` 退为克制中性态。
struct VigilDiffActionBadge: View {
    let title: String
    var isActive: Bool = false
    var isHovered: Bool = false
    var isSecondary: Bool = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        let foreground: Color = isSecondary
            ? Color.white.opacity(isActive ? 0.96 : 0.88)
            : PulsePalette.sky
        let fill: Color = if isSecondary {
            Color.white.opacity(
                isActive
                    ? (isHovered ? 0.16 : 0.11)
                    : (isHovered ? 0.11 : 0.06)
            )
        } else {
            PulsePalette.sky.opacity(
                isActive
                    ? (isHovered ? 0.28 : 0.22)
                    : (isHovered ? 0.24 : 0.14)
            )
        }
        let stroke: Color = if isSecondary {
            Color.white.opacity(
                isActive
                    ? (isHovered ? 0.30 : 0.22)
                    : (isHovered ? 0.22 : 0.12)
            )
        } else {
            PulsePalette.sky.opacity((isActive || isHovered) ? 0.48 : 0.32)
        }

        Text(title)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(foreground)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(shape.fill(fill))
            .overlay(
                shape.strokeBorder(stroke, lineWidth: 0.75)
            )
            .contentShape(shape)
    }
}

/// 统一「看 Diff」胶囊按钮（用于交付质检条、回退锚点确认条、文件改动抽屉顶栏）。
struct VigilDiffActionButton: View {
    let title: String
    var isActive: Bool = false
    var isSecondary: Bool = false
    var helpText: String = "在独立只读窗口查看代码改动"
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: action) {
            VigilDiffActionBadge(
                title: title,
                isActive: isActive,
                isHovered: isHovered,
                isSecondary: isSecondary
            )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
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

/// 跨会话历史踩坑提醒条：天蓝左竖线 + 历史踩坑元数据 + 历史解法摘要 + 一键复制历史解法按钮。
struct HistoricalTrapStrip: View {
    let trap: HistoricalTrapMatch
    var onCopySuggestion: (String) -> Void

    private var metadataText: String {
        let project = trap.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let date = trap.shortSolvedDate
        var parts: [String] = []
        if !project.isEmpty { parts.append(project) }
        if !date.isEmpty { parts.append(date) }
        var base = parts.joined(separator: " · ")
        if trap.occurrenceCount > 1 {
            base = base.isEmpty ? "×\(trap.occurrenceCount)" : "\(base) ×\(trap.occurrenceCount)"
        }
        return base
    }

    private var summaryText: String {
        trap.fixSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var trimmedPrompt: String? {
        let prompt = trap.suggestionPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        return prompt.isEmpty ? nil : prompt
    }

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.sky)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text("命中历史经验")
                        .font(NotchTypography.microBadgeBold)
                        .foregroundStyle(PulsePalette.sky)
                        .fixedSize()

                    if !metadataText.isEmpty {
                        Text(metadataText)
                            .font(NotchTypography.microBadgeMedium)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }

                if !summaryText.isEmpty {
                    Text(summaryText)
                        .font(NotchTypography.rowSecondary)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if let prompt = trimmedPrompt {
                copySuggestionButton(prompt)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(PulsePalette.sky.opacity(0.07))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(PulsePalette.sky.opacity(0.20), lineWidth: 1)
        )
    }

    private func copySuggestionButton(_ prompt: String) -> some View {
        Button {
            onCopySuggestion(prompt)
        } label: {
            Text("复制参考指引")
                .font(NotchTypography.microBadge)
                .lineLimit(1)
                .foregroundStyle(PulsePalette.sky)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule(style: .continuous).fill(PulsePalette.sky.opacity(0.16)))
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .help("复制历史已验证的参考指引，直接粘给 Agent 少走弯路")
    }
}

/// 统一异常条目：把并发撞车、仓库红线、运行期护栏收束为同一视觉语言，避免堆出多个重复红框和多个复制按钮。
struct UnifiedAlertEntry: Identifiable, Equatable {
    enum Kind: Equatable {
        case conflict
        case policy
        case guardrail
    }

    let id: String
    let kind: Kind
    let isRed: Bool
    let badge: String
    let location: String?
    let reason: String
    let prompt: String
}

/// 统一异常纠偏面板：所有当前异常逐行去重展示，右上角永远只有 1 个主操作按钮（单条「复制纠偏」，多条「复制全部纠偏 (N)」）。
struct UnifiedAlertPanel: View {
    let entries: [UnifiedAlertEntry]
    var onCopyPrompt: (String) -> Void
    var actionLabelOverride: String? = nil
    var actionIconOverride: String? = nil
    var actionHelpOverride: String? = nil
    var onSuppressNormal: (() -> Void)? = nil
    var onWhitelistCommand: (() -> Void)? = nil
    var isCalmObservationOnly: Bool = false

    @State private var expandedEntryIds: Set<String> = []

    private var hasRed: Bool {
        entries.contains(where: \.isRed)
    }

    private var tint: Color {
        hasRed ? PulsePalette.coral : PulsePalette.warn
    }

    private var combinedPrompt: String? {
        var uniquePrompts: [String] = []
        for entry in entries {
            let trimmed = entry.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, !uniquePrompts.contains(trimmed) {
                uniquePrompts.append(trimmed)
            }
        }
        guard !uniquePrompts.isEmpty else { return nil }
        if uniquePrompts.count == 1 {
            return uniquePrompts[0]
        }
        let lines = uniquePrompts.enumerated().map { idx, text in
            "\(idx + 1). \(text)"
        }
        return "请先处理以下 \(uniquePrompts.count) 个问题再继续：\n" + lines.joined(separator: "\n")
    }

    private var buttonLabel: String {
        entries.count > 1 ? "复制全部纠偏（\(entries.count)）" : "复制纠偏"
    }

    private var resolvedActionLabelOverride: String? {
        guard let raw = actionLabelOverride?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var resolvedActionLabel: String {
        resolvedActionLabelOverride ?? buttonLabel
    }

    private var resolvedActionIcon: String? {
        guard resolvedActionLabelOverride != nil else { return nil }
        if let icon = actionIconOverride?.trimmingCharacters(in: .whitespacesAndNewlines),
           !icon.isEmpty {
            return icon
        }
        return nil
    }

    private var resolvedActionHelp: String {
        if resolvedActionLabelOverride != nil,
           let help = actionHelpOverride?.trimmingCharacters(in: .whitespacesAndNewlines),
           !help.isEmpty {
            return help
        }
        return entries.count > 1 ? "将全部 \(entries.count) 条异常合并为一条编号指令复制到剪贴板" : "复制纠偏指令，直接粘给 Agent 修复"
    }

    var body: some View {
        if !entries.isEmpty {
            let visible = Array(entries.prefix(3))
            let overflowCount = max(0, entries.count - visible.count)
            let actionPayload: String? = combinedPrompt ?? (resolvedActionLabelOverride != nil ? entries.map(\.reason).joined(separator: "；") : nil)
            let hasEscapeHatch = onSuppressNormal != nil || onWhitelistCommand != nil
            let promoteCalmSuppress = isCalmObservationOnly && onSuppressNormal != nil

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(visible) { item in
                            entryRow(item)
                        }

                        if overflowCount > 0 {
                            Text("另有 \(overflowCount) 条异常（点击右侧一次复制全部）")
                                .font(NotchTypography.rowSecondary)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                                .padding(.leading, 15)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if promoteCalmSuppress, let onSuppressNormal {
                        Button(action: onSuppressNormal) {
                            Text("正常，别提醒")
                                .font(NotchTypography.microBadge)
                                .lineLimit(1)
                                .foregroundStyle(PulsePalette.primaryText)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.white.opacity(0.14)))
                                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color.white.opacity(0.16), lineWidth: 0.5))
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .fixedSize()
                        }
                        .buttonStyle(.plain)
                        .help("标记为正常耗时，24 小时内不再提醒该命令")
                    } else if let prompt = actionPayload {
                        Button {
                            onCopyPrompt(prompt)
                        } label: {
                            HStack(spacing: 4) {
                                if let icon = resolvedActionIcon {
                                    Image(systemName: icon)
                                        .font(.system(size: 9, weight: .semibold))
                                }
                                Text(resolvedActionLabel)
                                    .font(NotchTypography.microBadge)
                                    .monospacedDigit()
                                    .lineLimit(1)
                            }
                            .foregroundStyle(tint)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tint.opacity(0.16)))
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                        }
                        .buttonStyle(.plain)
                        .help(resolvedActionHelp)
                    }
                }

                if hasEscapeHatch {
                    HStack(spacing: 6) {
                        if !promoteCalmSuppress, let onSuppressNormal {
                            escapeHatchPill(
                                title: "正常，别提醒",
                                help: "标记为正常耗时，24 小时内不再提醒该命令",
                                action: onSuppressNormal
                            )
                        }

                        if let onWhitelistCommand {
                            escapeHatchPill(
                                title: "本项目不再提醒",
                                help: "将该命令加入本项目免打扰列表",
                                action: onWhitelistCommand
                            )
                        }

                        if promoteCalmSuppress, let prompt = actionPayload {
                            Button {
                                onCopyPrompt(prompt)
                            } label: {
                                Text(resolvedActionLabel)
                                    .font(NotchTypography.microBadge)
                                    .lineLimit(1)
                                    .foregroundStyle(PulsePalette.metaText)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule(style: .continuous).fill(Color.white.opacity(0.05)))
                                    .contentShape(Capsule(style: .continuous))
                                    .fixedSize()
                            }
                            .buttonStyle(.plain)
                            .help(resolvedActionHelp)
                        }
                    }
                    .padding(.leading, 15)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(hasRed ? PulsePalette.coral.opacity(0.07) : PulsePalette.silkElevatedFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(hasRed ? PulsePalette.coral.opacity(0.24) : tint.opacity(0.18), lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    private func escapeHatchPill(title: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(NotchTypography.microBadge)
                .lineLimit(1)
                .foregroundStyle(PulsePalette.secondaryText)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule(style: .continuous).fill(Color.white.opacity(0.07)))
                .overlay(Capsule(style: .continuous).strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5))
                .contentShape(Capsule(style: .continuous))
                .fixedSize()
        }
        .buttonStyle(.plain)
        .help(help)
    }

    private func iconName(for item: UnifiedAlertEntry) -> String {
        switch item.kind {
        case .conflict:
            return "exclamationmark.triangle.fill"
        case .policy:
            return item.isRed ? "shield.slash.fill" : "exclamationmark.shield.fill"
        case .guardrail:
            return item.isRed ? "exclamationmark.octagon.fill" : "exclamationmark.circle.fill"
        }
    }

    private func entryRow(_ item: UnifiedAlertEntry) -> some View {
        let itemTint = item.isRed ? PulsePalette.coral : PulsePalette.warn
        return HStack(alignment: .top, spacing: 5) {
            Image(systemName: iconName(for: item))
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(itemTint)
                .frame(width: 10, alignment: .center)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(item.badge)
                        .font(NotchTypography.sectionHeader)
                        .foregroundStyle(itemTint)
                        .fixedSize()

                    if let location = item.location, !location.isEmpty {
                        Text(location)
                            .font(NotchTypography.microBadgeMonoStrong)
                            .foregroundStyle(PulsePalette.primaryText)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(Capsule(style: .continuous).fill(itemTint.opacity(0.16)))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                let isExpanded = expandedEntryIds.contains(item.id)
                let canExpand = item.reason.count > 48 || item.reason.contains("\n")
                if canExpand {
                    Button {
                        if isExpanded {
                            expandedEntryIds.remove(item.id)
                        } else {
                            expandedEntryIds.insert(item.id)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.reason)
                                .font(NotchTypography.rowSecondary)
                                .lineSpacing(2)
                                .foregroundStyle(PulsePalette.bodyText)
                                .lineLimit(isExpanded ? nil : 2)
                                .truncationMode(.tail)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            Text(isExpanded ? "收起 ⌃" : "展开 ⌄")
                                .font(NotchTypography.microBadge)
                                .foregroundStyle(itemTint.opacity(0.85))
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(item.reason)
                } else {
                    Text(item.reason)
                        .font(NotchTypography.rowSecondary)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(item.reason)
                }
            }
        }
    }
}

/// v1.4 规则红线 / 契约违约条：用于已结束波次补充展示精准行号明细（避免和交付质检单抢按钮）。
struct PolicyViolationsStrip: View {
    let violations: [PolicyViolationItem]
    var showCopyButtons: Bool = true
    var onCopyFix: (String) -> Void

    @State private var expandedViolationKeys: Set<String> = []

    private var hasRed: Bool {
        violations.contains(where: \.isRed)
    }

    private var containerTint: Color {
        hasRed ? PulsePalette.coral : PulsePalette.warn
    }

    var body: some View {
        if !violations.isEmpty {
            let visible = Array(violations.prefix(3))
            let overflowCount = max(0, violations.count - visible.count)

            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(visible.enumerated()), id: \.offset) { entry in
                    violationRow(entry.element, index: entry.offset)
                }

                if overflowCount > 0 {
                    Text("另有 \(overflowCount) 条规则违约")
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(hasRed ? containerTint.opacity(0.065) : PulsePalette.silkSubFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(hasRed ? containerTint.opacity(0.24) : containerTint.opacity(0.18), lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    private func violationRow(_ item: PolicyViolationItem, index: Int) -> some View {
        let itemTint = item.isRed ? PulsePalette.coral : PulsePalette.warn
        let reasonText = stripRedundantLocationSuffix(item.reason, location: item.locationLabel)
        let displayReason = reasonText.isEmpty ? item.ruleId : reasonText
        let trimmedFix = item.fixPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let rowKey = "\(item.ruleId):\(item.locationLabel ?? ""):\(index)"
        let isExpanded = expandedViolationKeys.contains(rowKey)
        let canExpand = displayReason.count > 48 || displayReason.contains("\n")

        return HStack(alignment: .top, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                if let location = item.locationLabel {
                    Text(location)
                        .font(NotchTypography.microBadgeMonoStrong)
                        .foregroundStyle(itemTint.opacity(0.92))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                if canExpand {
                    Button {
                        if isExpanded {
                            expandedViolationKeys.remove(rowKey)
                        } else {
                            expandedViolationKeys.insert(rowKey)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(displayReason)
                                .font(NotchTypography.rowSecondary)
                                .lineSpacing(2)
                                .foregroundStyle(item.isRed ? PulsePalette.bodyText : PulsePalette.secondaryText)
                                .lineLimit(isExpanded ? nil : 2)
                                .truncationMode(.tail)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            Text(isExpanded ? "收起 ⌃" : "展开 ⌄")
                                .font(NotchTypography.microBadge)
                                .foregroundStyle(itemTint.opacity(0.85))
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help(displayReason)
                } else {
                    Text(displayReason)
                        .font(NotchTypography.rowSecondary)
                        .lineSpacing(2)
                        .foregroundStyle(item.isRed ? PulsePalette.bodyText : PulsePalette.secondaryText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(displayReason)
                }
            }

            Spacer(minLength: 4)

            if showCopyButtons, !trimmedFix.isEmpty {
                copyFixButton(trimmedFix, tint: itemTint)
            }
        }
    }

    private func copyFixButton(_ prompt: String, tint: Color) -> some View {
        Button {
            onCopyFix(prompt)
        } label: {
            Text("复制修复指令")
                .font(NotchTypography.microBadge)
                .lineLimit(1)
                .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule(style: .continuous).fill(tint.opacity(0.16)))
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .help("复制红线修复指令到剪贴板，直接粘给 Agent 修复")
    }
}

/// 去掉文案末尾与上方 `locationLabel` 重复的 `（order.ts:3）` / `(order.ts:3)`。
func stripRedundantLocationSuffix(_ rawReason: String, location: String?) -> String {
    let trimmed = rawReason.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let location, !location.isEmpty else { return trimmed }
    for suffix in ["（\(location)）", "(\(location))", "（\(location))", "(\(location)）"] {
        if trimmed.hasSuffix(suffix) {
            return String(trimmed.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
    return trimmed
}

/// 极小的「缓存」胶囊：提示这条叙事直接命中本地缓存，没有产生模型调用。
struct CacheHitCapsule: View {
    var body: some View {
        Text("缓存")
            .font(NotchTypography.microBadgeBold)
            .foregroundStyle(PulsePalette.metaText)
            .padding(.horizontal, 4)
            .padding(.vertical, 1)
            .background(Capsule(style: .continuous).fill(Color.white.opacity(0.08)))
            .fixedSize()
    }
}

/// 每秒重绘一次的「已耗时」小字：只重绘这一行，不牵动整张卡片；收起不可见时自动休眠。
/// 超过 120s 转柔沙金，提示「这一步可能耗时偏长」。
struct LiveElapsedText: View {
    let startedAtMs: Double
    var tint: Color = PulsePalette.secondaryText
    var prefix: String = "已耗时 "
    var stuckThresholdSeconds: Double = 120
    /// 传入整波开始时间时，当总耗时 > 60s 且与本步耗时差值 ≥ 10s，自动切换为「本步 XXs」。
    var waveStartedAtMs: Double? = nil
    var isPaused: Bool = false
    var font: Font = NotchTypography.rowSecondaryMono
    var useClockFormat: Bool = false

    @Environment(PulseStore.self) private var store: PulseStore?

    var body: some View {
        let effectivelyPaused = isPaused || !(store?.visualExpanded ?? true)
        if effectivelyPaused {
            elapsedLabel(at: Date())
        } else {
            TimelineView(.periodic(from: .now, by: 1.0)) { context in
                elapsedLabel(at: context.date)
            }
        }
    }

    private func elapsedLabel(at date: Date) -> some View {
        let nowSeconds = date.timeIntervalSince1970
        let elapsed = max(0, nowSeconds - startedAtMs / 1000.0)
        let stuck = elapsed > stuckThresholdSeconds
        let effectivePrefix = resolvedPrefix(stepElapsed: elapsed, nowSeconds: nowSeconds)
        let durationText = useClockFormat ? clockDurationText(elapsed) : compactDurationText(elapsed)
        return Text("\(effectivePrefix)\(durationText)")
            .font(font)
            .monospacedDigit()
            .foregroundStyle(stuck ? PulsePalette.warn : tint)
            .lineLimit(1)
            .fixedSize()
    }

    private func resolvedPrefix(stepElapsed: Double, nowSeconds: Double) -> String {
        guard let waveStartedAtMs, waveStartedAtMs > 0 else { return prefix }
        let totalElapsed = max(0, nowSeconds - waveStartedAtMs / 1000.0)
        if totalElapsed > 60 && abs(totalElapsed - stepElapsed) >= 10 {
            return "本步 "
        }
        return prefix
    }
}

func drawerCardBackground(radius: CGFloat) -> some View {
    RoundedRectangle(cornerRadius: radius, style: .continuous)
        .fill(PulsePalette.cardFill)
}

// ============================================================================
// 文本与时长格式化工具
// ============================================================================

func abbreviateHome(_ path: String) -> String {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    if path == home { return "~" }
    if path.hasPrefix(home + "/") {
        return "~" + String(path.dropFirst(home.count))
    }
    return path
}

func shortDurationText(_ seconds: Double) -> String {
    if seconds < 60 { return String(format: "%.0fs", seconds) }
    let total = Int(seconds.rounded())
    return String(format: "%d:%02d", total / 60, total % 60)
}

/// 「2m 14s / 42s / 1h 3m」这种人话短时长。
func compactDurationText(_ seconds: Double) -> String {
    let total = Int(max(0, seconds).rounded())
    if total < 60 { return "\(total)s" }
    if total < 3600 { return "\(total / 60)m \(total % 60)s" }
    return "\(total / 3600)h \((total % 3600) / 60)m"
}

/// Scheme A 统一时钟格式：`0:01` / `0:43` / `3:35` / `1:03:12`（专配 SF Pro `.monospacedDigit()`）。
func clockDurationText(_ seconds: Double) -> String {
    let total = Int(max(0, seconds).rounded())
    if total >= 3600 {
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        return String(format: "%d:%02d:%02d", h, m, s)
    }
    return String(format: "%d:%02d", total / 60, total % 60)
}

func singleLinePrompt(_ text: String) -> String {
    text
        .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

func shortFilePath(_ path: String) -> String {
    let parts = path.split(separator: "/")
    guard parts.count > 2 else { return path }
    return parts.suffix(2).joined(separator: "/")
}

/// 文件行只显示文件名（`NotchGeometry.swift`），目录靠 help / 折叠明细去看。
func fileName(_ path: String) -> String {
    path.split(separator: "/").last.map(String.init) ?? path
}

/// 两段文案是否「其实说的是同一句话」（去重口径）。
/// 去首尾空白与引号 / 标点后完全相同，或一方以另一方的前 12 个字符开头，就算重复。
func isDuplicateText(_ candidate: String, of baseline: String) -> Bool {
    let lhs = dedupeKey(candidate)
    let rhs = dedupeKey(baseline)
    guard !lhs.isEmpty, !rhs.isEmpty else { return false }
    if lhs == rhs { return true }
    let rhsHead = String(rhs.prefix(12))
    if lhs.hasPrefix(rhsHead) { return true }
    let lhsHead = String(lhs.prefix(12))
    return rhs.hasPrefix(lhsHead)
}

/// 去重用的归一化键：先压成一行，再剔掉首尾的引号 / 标点 / 空白（不看标点差异）。
func dedupeKey(_ raw: String) -> String {
    let noise = CharacterSet(
        charactersIn: "“”\"'‘’「」『』《》…—·.,;:!?。，、；：！？()（）[]【】-– "
    )
    return singleLinePrompt(raw).trimmingCharacters(in: noise)
}

/// 波次叙事文本清洗：压成一行、去掉中英文模板废话前缀与 Markdown 列表/标题标记，全空返回 nil。
func readableWaveText(_ raw: String) -> String? {
    var normalized = singleLinePrompt(raw)
    guard !normalized.isEmpty else { return nil }

    let boilerplatePrefixes = [
        "完成。本次运行摘要：", "完成。本次运行摘要:",
        "完成！本次运行摘要：", "完成！本次运行摘要:",
        "已完成。本次运行摘要：", "已完成。本次运行摘要:",
        "本次运行摘要：", "本次运行摘要:",
        "运行摘要：", "运行摘要:",
        "执行摘要：", "执行摘要:",
        "任务摘要：", "任务摘要:",
    ]

    var didStripBoilerplate = false
    var didStrip = true
    while didStrip && !normalized.isEmpty {
        didStrip = false
        // 剥离 markdown 标题前缀 `#+ `
        if normalized.hasPrefix("#") {
            let trimmedHashes = normalized.drop { $0 == "#" }
            if let first = trimmedHashes.first, first.isWhitespace {
                normalized = trimmedHashes.trimmingCharacters(in: .whitespacesAndNewlines)
                didStrip = true
                continue
            }
        }
        // 剥离列表前缀 `- ` / `* ` / `• ` / `· `
        for bullet in ["- ", "* ", "• ", "· "] where normalized.hasPrefix(bullet) {
            normalized = String(normalized.dropFirst(bullet.count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            didStrip = true
            break
        }
        if didStrip { continue }
        // 单次剥离明确的中文 agent 汇报模板头（不误伤「收件箱：/摘要：」等正常业务主语）
        if !didStripBoilerplate {
            for prefix in boilerplatePrefixes where normalized.hasPrefix(prefix) {
                normalized = String(normalized.dropFirst(prefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                didStripBoilerplate = true
                didStrip = true
                break
            }
        }
    }

    guard !normalized.isEmpty else { return nil }
    let lowered = normalized.lowercased()
    let templatePrefixes = [
        "you are a", "you are an", "you're a", "your task is",
        "as an ai", "please act as", "# instructions", "instructions:",
    ]
    if templatePrefixes.contains(where: { lowered.hasPrefix($0) }) { return nil }
    // 纯英文工程模板（无任何 CJK）且很长时也不上台面。
    if normalized.count > 48, !containsCJKText(normalized) { return nil }
    return normalized
}

func containsCJKText(_ text: String) -> Bool {
    text.unicodeScalars.contains { scalar in
        (0x4E00...0x9FFF).contains(scalar.value) || (0x3400...0x4DBF).contains(scalar.value)
    }
}

// ============================================================================
// 增删行展示规则（代码改动汇总 / 单文件行 / 时间线节点三处共用）
// ============================================================================

/// 增删行文案规则：**0 行一律不展示**。
///
/// 纯符号改名、只删不改的极端场景里 daemon 会下发 `addedLines: 0 / removedLines: 0`，
/// 旧实现会直接渲染成 `+0 -0` —— 看起来像“改动了 0 行”的假信号，视觉上是噪点。
/// 统一收在这里：`> 0` 才给 `+N` / `-M`，否则返回 nil，UI 侧 `if let` 整个 Text 都不占位。
public enum LineDeltaText {
    public static func added(_ lines: Int) -> String? {
        lines > 0 ? "+\(lines)" : nil
    }

    public static func removed(_ lines: Int) -> String? {
        lines > 0 ? "-\(lines)" : nil
    }
}

// ============================================================================
// 旧版 daemon 兼容回落卡片（无 workspaces 时使用）
// ============================================================================

/// 旧版会话摘要卡。
struct SessionSummaryCard: View {
    let session: LiveSessionSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 7) {
                AgentLogoView(
                    agentType: session.agentType,
                    isProcessing: false,
                    size: 13
                )

                Text(session.projectName)
                    .font(NotchTypography.heroTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                agentBadge(session.agentType)

                Spacer(minLength: 6)

                vitalsBadge(for: session)
            }

            if !session.cwd.isEmpty {
                HStack(spacing: 4) {
                    Image(systemName: "folder")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(PulsePalette.metaText)
                    Text(abbreviateHome(session.cwd))
                        .font(NotchTypography.microBadgeMono)
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            if !session.projection.currentTurnPrompt.isEmpty {
                Text(session.projection.currentTurnPrompt)
                    .font(NotchTypography.rowSecondaryRegular)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .help(session.projection.currentTurnPrompt)
            }

            HStack(spacing: 5) {
                metricChip("动作", "\(session.projection.summary.totalActions)", tint: nil)
                metricChip("改动", "\(session.projection.summary.uniqueTouchedFiles.count)", tint: nil)
                metricChip(
                    "验证通过/失败",
                    "\(session.projection.summary.verifyPassCount)/\(session.projection.summary.verifyFailCount)",
                    tint: session.projection.summary.verifyFailCount > 0 ? PulsePalette.coral : PulsePalette.emerald
                )
                metricChip(
                    "未验证改动",
                    "\(session.projection.summary.unverifiedMutationsRemaining)",
                    tint: session.projection.summary.unverifiedMutationsRemaining > 0 ? PulsePalette.warn : nil
                )
                Spacer(minLength: 0)
            }

            if session.liveState == .waitingUser, let prompt = session.waitingPrompt, !prompt.isEmpty {
                HStack(alignment: .top, spacing: 5) {
                    Image(systemName: "hand.raised.fill")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(PulsePalette.amber)
                        .padding(.top, 2)
                    Text(prompt)
                        .font(NotchTypography.rowSecondaryRegular)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(prompt)
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 12))
    }

    /// 品牌标签：替代原来干瘪的小灰字，已知宿主用品牌色，未知/OTLP 宿主用素体玉守玉青色。
    private func agentBadge(_ agentType: String) -> some View {
        let tint: Color = AgentBrand.accentColor(for: agentType)
        return Text(AgentBrand.displayName(for: agentType))
            .font(NotchTypography.microBadgeRounded)
            .foregroundStyle(tint.opacity(0.92))
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule(style: .continuous).fill(tint.opacity(0.14)))
            .fixedSize()
    }

    private func vitalsBadge(for session: LiveSessionSnapshot) -> some View {
        let state = session.liveState
        let tint = lifecycleColor(state)
        var label = state.label
        if state == .executingTool, let tool = session.activeTool, !tool.toolName.isEmpty {
            label = "\(state.label) · \(tool.toolName)"
        }
        let elapsed: String? = state == .executingTool
            ? session.activeTool.flatMap { elapsedText(for: $0) }
            : nil

        return HStack(spacing: 5) {
            StatusDot(color: tint, size: 6, glowing: state.isBusy)
            Text(label)
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .help(label)
            if let elapsed {
                Text(elapsed)
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Capsule(style: .continuous).fill(tint.opacity(0.15)))
        .overlay(Capsule(style: .continuous).stroke(tint.opacity(0.26), lineWidth: 1))
        .frame(maxWidth: 260, alignment: .trailing)
    }

    private func metricChip(_ label: String, _ value: String, tint: Color?) -> some View {
        HStack(spacing: 3) {
            Text(label)
                .font(NotchTypography.microBadgeMedium)
                .foregroundStyle(PulsePalette.metaText)
            Text(value)
                .font(NotchTypography.rowSecondaryStrong)
                .monospacedDigit()
                .foregroundStyle(tint ?? PulsePalette.bodyText)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(PulsePalette.cardFill)
        )
        .fixedSize()
    }

    private func elapsedText(for tool: ActiveToolStatus) -> String? {
        let started = Date(timeIntervalSince1970: tool.startedAt / 1000.0)
        let seconds = Date().timeIntervalSince(started)
        guard seconds >= 0 else { return nil }
        return shortDurationText(seconds)
    }
}

/// TurnCard / EpisodeCard 共用的折叠文件清单。
private struct LegacyFileListSection: View {
    let touchedFiles: [String]
    let inspectedFiles: [String]
    @Binding var isExpanded: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Hairline()
        filesToggle
        if isExpanded {
            fileList
        }
    }

    private var filesToggle: some View {
        Button {
            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) { isExpanded.toggle() }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.system(size: 8, weight: .semibold))
                Text("改动 \(touchedFiles.count) 文件")
                    .font(NotchTypography.microBadgeMedium)
                    .monospacedDigit()
                if !inspectedFiles.isEmpty {
                    Text("· 阅读 \(inspectedFiles.count) 文件")
                        .font(NotchTypography.microBadgeMedium)
                        .monospacedDigit()
                }
                Spacer(minLength: 0)
            }
            .foregroundStyle(PulsePalette.metaText)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var fileList: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(touchedFiles.prefix(10).enumerated()), id: \.offset) { item in
                fileRow(item.element, tint: PulsePalette.warn, badge: "改")
            }
            ForEach(Array(inspectedFiles.prefix(10).enumerated()), id: \.offset) { item in
                fileRow(item.element, tint: PulsePalette.metaText, badge: "读")
            }
        }
        .padding(.leading, 2)
    }

    private func fileRow(_ path: String, tint: Color, badge: String) -> some View {
        HStack(spacing: 5) {
            Text(badge)
                .font(NotchTypography.microBadgeBold)
                .foregroundStyle(tint)
                .frame(width: 10, alignment: .center)
            Text(shortFilePath(path))
                .font(NotchTypography.microBadgeMono)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 0)
        }
    }
}

/// 旧版 TurnCard — 一轮任务的主卡片（紧凑高密度：轮次 + 阶段轨迹 + 叙事 + 文件）。
struct TurnCard: View {
    let store: PulseStore
    let session: LiveSessionSnapshot
    let turn: TurnProjection

    @State private var showFiles = false

    private var effectiveRunning: Bool {
        turn.isRunning && session.liveState.isBusy
    }

    private var durationText: String {
        guard let seconds = turn.durationSeconds else {
            return effectiveRunning ? "进行中" : "已结束"
        }
        let base = shortDurationText(seconds)
        return effectiveRunning ? "已跑 \(base)" : base
    }

    private var renderableSteps: [TurnMicroStep] {
        turn.microSteps.filter(\.isRenderable)
    }

    private var hasFiles: Bool {
        !turn.touchedFiles.isEmpty || !turn.inspectedFiles.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            headerRow
            promptLine
            if !renderableSteps.isEmpty { microStepStrip }
            narrativeBlock
            if hasFiles {
                LegacyFileListSection(
                    touchedFiles: turn.touchedFiles,
                    inspectedFiles: turn.inspectedFiles,
                    isExpanded: $showFiles
                )
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(effectiveRunning ? Color.white.opacity(0.075) : PulsePalette.cardFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(effectiveRunning ? Color.white.opacity(0.16) : PulsePalette.hairline, lineWidth: 1)
        )
    }

    private var headerRow: some View {
        HStack(spacing: 5) {
            Text("第 \(turn.displayNumber) 轮")
                .font(NotchTypography.microBadgeBold)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.secondaryText)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(PulsePalette.cardFillStrong)
                )

            phaseChip(turn.dominantPhase)
            evidenceBadge(turn.evidenceLevel)

            if turn.isRunning {
                StatusDot(color: lifecycleColor(.executingTool), size: 5, glowing: true)
            }

            Spacer(minLength: 4)

            Text("\(durationText) · \(turn.actionCount) 动作")
                .font(NotchTypography.microBadgeMono)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .lineLimit(1)
                .fixedSize()
        }
    }

    private func phaseChip(_ phase: EpisodePhase) -> some View {
        let tint = phaseColor(phase)
        return Text(phase.label)
            .font(NotchTypography.microBadge)
            .foregroundStyle(tint)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(tint.opacity(0.15))
            )
            .fixedSize()
    }

    private func evidenceBadge(_ level: EvidenceLevel) -> some View {
        let tint = evidenceColor(level)
        return HStack(spacing: 3) {
            Image(systemName: evidenceIcon(level))
                .font(.system(size: 8, weight: .semibold))
            Text(level.badgeLabel)
                .font(NotchTypography.microBadge)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(tint.opacity(0.10))
        )
        .fixedSize()
    }

    @ViewBuilder
    private var promptLine: some View {
        let text = singleLinePrompt(turn.userPrompt)
        if !text.isEmpty {
            Text("“\(text)”")
                .font(NotchTypography.rowSecondaryRegular)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(text)
        }
    }

    private var microStepStrip: some View {
        let steps = renderableSteps
        let visible = Array(steps.prefix(6))
        let overflow = steps.count - visible.count

        return HStack(spacing: 4) {
            ForEach(Array(visible.enumerated()), id: \.offset) { item in
                microStepChip(item.element)
                if item.offset < visible.count - 1 {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 7, weight: .semibold))
                        .foregroundStyle(PulsePalette.tertiaryText)
                }
            }
            if overflow > 0 {
                Text("+\(overflow)")
                    .font(NotchTypography.microBadgeRounded)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .padding(.horizontal, 2)
            }
            Spacer(minLength: 0)
        }
    }

    private func microStepChip(_ step: TurnMicroStep) -> some View {
        let tint = phaseColor(step.phase)
        return Text(microStepLabel(step))
            .font(NotchTypography.microBadge)
            .monospacedDigit()
            .foregroundStyle(tint.opacity(0.90))
            .padding(.horizontal, 4)
            .padding(.vertical, 1)
            .background(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(tint.opacity(0.08))
            )
            .fixedSize()
    }

    private func microStepLabel(_ step: TurnMicroStep) -> String {
        switch step.phase {
        case .verifying:
            if step.verifyFailCount > 0 { return "验证✗ \(step.verifyFailCount)" }
            if step.verifyPassCount > 0 { return "验证✓ \(step.verifyPassCount)" }
            return "验证 \(step.actionCount)"
        case .exploring:
            return "探索 \(step.actionCount)"
        case .mutating:
            return "修改 \(step.actionCount)"
        case .recovering:
            return "排错 \(step.actionCount)"
        }
    }

    @ViewBuilder
    private var narrativeBlock: some View {
        HStack(alignment: .top, spacing: 5) {
            Image(systemName: "text.append")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.tertiaryText)
                .padding(.top, 2)
            Text(turn.toolsSummary)
                .font(NotchTypography.rowSecondaryRegular)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .help(turn.toolsSummary)
            Spacer(minLength: 0)
        }
    }
}

/// 旧版 EpisodeCard — 阶段卡片（老版本 daemon 不发 turns 时的优雅回落）。
struct EpisodeCard: View {
    let store: PulseStore
    let session: LiveSessionSnapshot
    let episode: Episode
    let ordinal: Int

    @State private var showFiles = false

    private var durationText: String {
        guard let seconds = episode.durationSeconds else { return "进行中" }
        return shortDurationText(seconds)
    }

    private var toolsSummary: String {
        guard !episode.toolsUsed.isEmpty else { return "本阶段没有工具调用，仅有静默推理。" }
        let parts = episode.toolsUsed
            .sorted { lhs, rhs in
                lhs.value == rhs.value ? lhs.key < rhs.key : lhs.value > rhs.value
            }
            .prefix(4)
            .map { "\($0.key) ×\($0.value)" }
        return "工具轨迹：" + parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            headerRow
            annotationBlock
            if !episode.touchedFiles.isEmpty || !episode.inspectedFiles.isEmpty {
                LegacyFileListSection(
                    touchedFiles: episode.touchedFiles,
                    inspectedFiles: episode.inspectedFiles,
                    isExpanded: $showFiles
                )
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(PulsePalette.cardFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 1)
        )
    }

    private var headerRow: some View {
        HStack(spacing: 5) {
            Text(String(format: "T%02d", ordinal))
                .font(NotchTypography.microBadgeMonoStrong)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)

            phaseChip
            evidenceBadge

            Spacer(minLength: 4)

            Text("\(durationText) · \(episode.actionCount) 动作")
                .font(NotchTypography.microBadgeMono)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .lineLimit(1)
                .fixedSize()
        }
    }

    private var phaseChip: some View {
        let tint = phaseColor(episode.phase)
        return Text(episode.phase.label)
            .font(NotchTypography.microBadge)
            .foregroundStyle(tint)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(tint.opacity(0.15))
            )
            .fixedSize()
    }

    private var evidenceBadge: some View {
        let tint = evidenceColor(episode.evidenceLevel)
        return HStack(spacing: 3) {
            Image(systemName: evidenceIcon(episode.evidenceLevel))
                .font(.system(size: 8, weight: .semibold))
            Text(episode.evidenceLevel.badgeLabel)
                .font(NotchTypography.microBadge)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(tint.opacity(0.10))
        )
        .fixedSize()
    }

    @ViewBuilder
    private var annotationBlock: some View {
        HStack(alignment: .top, spacing: 5) {
            Image(systemName: "text.append")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.tertiaryText)
                .padding(.top, 2)
            Text(toolsSummary)
                .font(NotchTypography.rowSecondaryRegular)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .help(toolsSummary)
            Spacer(minLength: 0)
        }
    }
}
