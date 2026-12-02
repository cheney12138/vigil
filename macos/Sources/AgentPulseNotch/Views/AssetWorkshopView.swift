import SwiftUI
import Foundation

// ============================================================================
// AssetWorkshopView — SmartFlow 经验资产沉淀工坊
//
// 与「实时任务监护」共享同一物理刘海台前入口：
//   - 默认自动展开首张候选卡，开箱即见「原话证据 + Diff 预览 + 确认沉淀」；
//   - 手风琴单卡展开，单页最多渲染前 10 条；
//   - macOS 26 避坑：禁用 `.blur(...)` 与 `.compositingGroup()`。
// ============================================================================

struct AssetWorkshopView: View {
    let store: PulseStore

    private static let maxVisibleCandidates = 10

    @State private var expandedId: String?

    private var visibleCandidates: [AssetCandidate] {
        store.filteredAssetCandidates
    }

    private var displayedCandidates: [AssetCandidate] {
        Array(visibleCandidates.prefix(Self.maxVisibleCandidates))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if store.assetCandidates.isEmpty {
                emptyWorkshopCard
            } else if displayedCandidates.isEmpty {
                emptyScopeCard
            } else {
                ForEach(displayedCandidates) { candidate in
                    AssetCandidateCard(
                        store: store,
                        candidate: candidate,
                        isExpanded: expandedId == candidate.id,
                        onToggle: {
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
                                expandedId = (expandedId == candidate.id) ? nil : candidate.id
                            }
                        }
                    )
                }

                if visibleCandidates.count > Self.maxVisibleCandidates {
                    Text("还有 \(visibleCandidates.count - Self.maxVisibleCandidates) 条候选，处理当前条目后自动递补")
                        .font(.system(size: 8.5, weight: .medium))
                        .foregroundStyle(PulsePalette.tertiaryText)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.top, 2)
                }
            }
        }
        .onAppear {
            syncExpandedSelection()
        }
        .onChange(of: store.selectedAssetScope) { _, _ in
            expandedId = displayedCandidates.first?.id
        }
        .onChange(of: displayedCandidates.map(\.id)) { _, _ in
            syncExpandedSelection()
        }
    }

    private func syncExpandedSelection() {
        let visibleIds = displayedCandidates.map(\.id)
        if let current = expandedId, visibleIds.contains(current) {
            return
        }
        expandedId = visibleIds.first
    }

    private var emptyWorkshopCard: some View {
        VStack(spacing: 9) {
            Image(systemName: "sparkles")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(PulsePalette.sky)

            Text("暂无待沉淀经验")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(PulsePalette.primaryText)

            Text("后台会自动从 Pi / Antigravity / Claude / Codex 会话中提炼高频纠偏与避坑规范")
                .font(.system(size: 10))
                .foregroundStyle(PulsePalette.secondaryText)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)

            Button {
                store.setDrawerMode(.runtime)
            } label: {
                Text("返回实时监控")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.cardFillStrong)
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(Color.white.opacity(0.16), lineWidth: 1)
                    )
                    .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(.plain)
            .padding(.top, 2)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity)
        .background(drawerCardBackground(radius: 12))
    }

    private var emptyScopeCard: some View {
        VStack(spacing: 8) {
            Text("当前分组暂无待审阅经验")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(PulsePalette.primaryText)

            Button {
                store.selectAssetScope("all")
            } label: {
                Text("查看全部候选（\(store.pendingAssetCount)）")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(PulsePalette.sky)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.sky.opacity(0.14))
                    )
                    .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(.plain)
        }
        .padding(14)
        .frame(maxWidth: .infinity)
        .background(drawerCardBackground(radius: 12))
    }
}

// MARK: - 经验候选卡

private struct AssetCandidateCard: View {
    private struct ActiveTarget {
        let optionId: String?
        let exportKind: AssetExportKind
        let displayTargetPath: String
        let writeMode: AssetWriteMode
        let draftContent: String
        let previewDiff: String
        let canWrite: Bool
    }

    let store: PulseStore
    let candidate: AssetCandidate
    let isExpanded: Bool
    let onToggle: () -> Void

    @State private var selectedOptionId: String?

    private var activeTarget: ActiveTarget {
        if let options = candidate.targetOptions, !options.isEmpty {
            let selected = options.first(where: { $0.id == selectedOptionId }) ?? options[0]
            return ActiveTarget(
                optionId: selected.id,
                exportKind: selected.exportKind,
                displayTargetPath: selected.displayTargetPath,
                writeMode: selected.writeMode,
                draftContent: selected.draftContent,
                previewDiff: selected.previewDiff,
                canWrite: selected.canWrite
            )
        }
        return ActiveTarget(
            optionId: nil,
            exportKind: candidate.exportKind,
            displayTargetPath: candidate.displayTargetPath,
            writeMode: candidate.writeMode,
            draftContent: candidate.draftContent,
            previewDiff: candidate.previewDiff,
            canWrite: candidate.canWrite
        )
    }

    private var exportMeta: (label: String, color: Color) {
        if let optionId = activeTarget.optionId, optionId.hasPrefix("rulebook:") {
            return ("领域手册", PulsePalette.sky)
        }
        switch activeTarget.exportKind {
        case .l1Rule:
            return ("AGENTS.md 规则", PulsePalette.emerald)
        case .featureBrief:
            return ("需求活手册", PulsePalette.amber)
        case .l2Skill:
            return ("SKILL 脚手架", PulsePalette.violet)
        case .l3Hook:
            return ("门禁规则", PulsePalette.coral)
        }
    }

    private var scopeLabel: String {
        candidate.scope == "global" ? "全局通用" : candidate.projectName
    }

    private var frequencyLabel: String {
        if candidate.distinctSessionCount > 1 {
            return "跨 \(candidate.distinctSessionCount) 会话 · \(candidate.hitCount) 次"
        }
        return "\(candidate.hitCount) 次澄清 · \(Int((candidate.confidence * 100).rounded()))%"
    }

    private var isInFlight: Bool {
        store.inFlightAssetIds.contains(candidate.id)
    }

    private var diffLines: [String] {
        if activeTarget.exportKind == .l3Hook,
           let structured = structuredL3HookLines(from: activeTarget.draftContent) {
            return structured
        }
        let raw = activeTarget.previewDiff.isEmpty ? activeTarget.draftContent : activeTarget.previewDiff
        return cleanedDiffLines(from: raw)
    }

    private func cleanedDiffLines(from raw: String) -> [String] {
        guard !raw.isEmpty else { return [] }
        var result: [String] = []
        for line in raw.components(separatedBy: .newlines) {
            guard line.contains("smartflow-asset:") else {
                result.append(line)
                continue
            }
            let stripped = line
                .replacingOccurrences(
                    of: #"\s*<!--\s*smartflow-asset:[^>]*-->"#,
                    with: "",
                    options: .regularExpression
                )
                .replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
            let remainderWithoutDiffMarker = stripped
                .replacingOccurrences(of: #"^[+\-]\s*"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
            if !remainderWithoutDiffMarker.isEmpty {
                result.append(stripped)
            }
        }
        return result
    }

    private func structuredL3HookLines(from draftContent: String) -> [String]? {
        guard let data = draftContent.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let pattern = dict["pattern"] as? String,
              let action = dict["action"] as? String,
              let reason = dict["reason"] as? String,
              !pattern.isEmpty else {
            return nil
        }

        let readablePattern = humanReadableCommandPattern(pattern)
        let readableAction: String
        switch action.lowercased() {
        case "confirm":
            readableAction = "执行前在灵动岛弹窗确认（拒绝即拦截）"
        case "deny":
            readableAction = "执行前 0ms 直接拦截并打回"
        default:
            readableAction = action
        }
        let cleanReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)

        return [
            "+ 匹配命令：\(readablePattern)",
            "+ 门禁动作：\(readableAction)",
            "+ 拦截说明：\(cleanReason.isEmpty ? "命中敏感操作保护规则" : cleanReason)",
        ]
    }

    private func humanReadableCommandPattern(_ pattern: String) -> String {
        var cleaned = pattern
        cleaned = cleaned.replacingOccurrences(of: #"\\b"#, with: "")
        cleaned = cleaned.replacingOccurrences(of: #"\b"#, with: "")
        cleaned = cleaned.replacingOccurrences(of: #"\\s+"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\s+"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\\s*"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\s*"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\\s"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: #"\s"#, with: " ")
        cleaned = cleaned.replacingOccurrences(of: "(?:", with: "(")
        cleaned = cleaned.replacingOccurrences(of: "|", with: " | ")
        cleaned = cleaned
            .replacingOccurrences(of: #"^\^|\$$"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? pattern : cleaned
    }

    private func formattedEvidenceDate(_ timestampMs: Double) -> String? {
        guard timestampMs > 0, timestampMs.isFinite else { return nil }
        let date = Date(timeIntervalSince1970: timestampMs / 1000.0)
        let components = Calendar.current.dateComponents([.month, .day], from: date)
        guard let month = components.month, let day = components.day else { return nil }
        return String(format: "%02d-%02d", month, day)
    }

    private func visibleContextNote(for evidence: AssetEvidenceSnippet) -> String? {
        guard let raw = evidence.contextNote?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        if store.selectedAssetScope != "all", raw == candidate.projectName {
            return nil
        }
        return raw
    }

    private func evidenceMetaText(for evidence: AssetEvidenceSnippet) -> String? {
        let datePart = formattedEvidenceDate(evidence.timestamp)
        let notePart = visibleContextNote(for: evidence)
        switch (datePart, notePart) {
        case let (.some(date), .some(note)):
            return "\(date) · \(note)"
        case let (.some(date), .none):
            return date
        case let (.none, .some(note)):
            return note
        case (.none, .none):
            return nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            headerSection

            if isExpanded {
                expandedSection
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(drawerCardBackground(radius: 11))
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .stroke(isExpanded ? Color.white.opacity(0.12) : Color.clear, lineWidth: 1)
        )
    }

    // MARK: - 收起头部（整行可点）

    private var headerSection: some View {
        Button(action: onToggle) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 5) {
                    Text(exportMeta.label)
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(exportMeta.color)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(exportMeta.color.opacity(0.15))
                        )

                    if store.selectedAssetScope == "all" {
                        Text(scopeLabel)
                            .font(.system(size: 8.5, weight: .medium))
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(Color.white.opacity(0.06))
                            )
                    }

                    Spacer(minLength: 6)

                    Text(frequencyLabel)
                        .font(.system(size: 8.5, weight: .medium, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()

                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(PulsePalette.tertiaryText)
                        .frame(width: 12, alignment: .center)
                }

                Text(candidate.title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(isExpanded ? nil : 1)
                    .fixedSize(horizontal: false, vertical: isExpanded)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - 展开详情（证据 + Diff + 操作）

    private var expandedSection: some View {
        VStack(alignment: .leading, spacing: 9) {
            if !candidate.evidences.isEmpty {
                evidenceSection
            }

            diffPreviewSection

            actionBar
        }
    }

    private var evidenceSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(candidate.evidences.prefix(2))) { ev in
                HStack(alignment: .top, spacing: 7) {
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.65))
                        .frame(width: 2)

                    VStack(alignment: .leading, spacing: 2) {
                        Text("“\(ev.quote)”")
                            .font(.system(size: 10.5))
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)

                        if let metaText = evidenceMetaText(for: ev) {
                            Text(metaText)
                                .font(.system(size: 8.5))
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private var diffPreviewSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let options = candidate.targetOptions, options.count > 1 {
                targetOptionsRow(options)
            }

            HStack(spacing: 5) {
                Image(systemName: "doc.text")
                    .font(.system(size: 9, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)

                Text(activeTarget.displayTargetPath)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Spacer(minLength: 6)

                Text(activeTarget.canWrite ? activeTarget.writeMode.label : "目录不在本机 · 仅可复制")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(activeTarget.canWrite ? PulsePalette.secondaryText : PulsePalette.amber)
                    .fixedSize()
            }

            if !diffLines.isEmpty {
                VStack(alignment: .leading, spacing: 1.5) {
                    ForEach(Array(diffLines.enumerated()), id: \.offset) { item in
                        let line = item.element
                        Text(line.isEmpty ? " " : line)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(
                                line.hasPrefix("+")
                                    ? PulsePalette.emerald.opacity(0.92)
                                    : PulsePalette.secondaryText
                            )
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.black.opacity(0.45))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(PulsePalette.hairline, lineWidth: 1)
                )
            }
        }
    }

    private func targetOptionsRow(_ options: [AssetTargetOption]) -> some View {
        HStack(spacing: 6) {
            Text("落盘至")
                .font(.system(size: 8.5, weight: .medium))
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize()

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    ForEach(options) { option in
                        let isSelected = option.id == activeTarget.optionId
                        Button {
                            selectedOptionId = option.id
                        } label: {
                            Text(option.label)
                                .font(.system(size: 9, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(isSelected ? PulsePalette.sky.opacity(0.16) : Color.white.opacity(0.05))
                                )
                                .overlay(
                                    Capsule(style: .continuous)
                                        .stroke(isSelected ? PulsePalette.sky.opacity(0.4) : Color.clear, lineWidth: 1)
                                )
                                .contentShape(Capsule(style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.vertical, 1)
            }
        }
    }

    private var actionBar: some View {
        HStack(spacing: 7) {
            if activeTarget.canWrite {
                Button {
                    store.submitAssetDecision(
                        candidateId: candidate.id,
                        action: .promote,
                        targetOptionId: activeTarget.optionId
                    )
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "sparkles")
                            .font(.system(size: 9, weight: .semibold))
                        Text(isInFlight ? "写入中…" : "确认沉淀")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(Color.black.opacity(0.92))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.emerald.opacity(isInFlight ? 0.55 : 0.92))
                    )
                    .contentShape(Capsule(style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isInFlight)
            } else {
                Button {
                    store.copyToClipboard(activeTarget.draftContent, toast: "草案内容已复制 ✓")
                } label: {
                    HStack(spacing: 3.5) {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text("复制草案")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.cardFillStrong)
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(PulsePalette.hairline, lineWidth: 1)
                    )
                    .contentShape(Capsule(style: .continuous))
                }
                .buttonStyle(.plain)
            }

            Spacer(minLength: 0)

            Button {
                store.submitAssetDecision(candidateId: candidate.id, action: .dismiss)
            } label: {
                Text("忽略")
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .contentShape(Capsule(style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(isInFlight)
        }
        .padding(.top, 1)
    }
}
