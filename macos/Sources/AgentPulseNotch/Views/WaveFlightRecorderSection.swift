import Foundation

// ============================================================================
// WaveFlightRecorderPresentation — 波次撤销多时间点纯表示与去重逻辑
// ----------------------------------------------------------------------------
// 设计约束：
//   - 不挂载任何独立区块，也不使用 SwiftUI 视图修饰符；
//   - 全程纯中文用户文案，不暴露内部工程术语或百分比。
// ============================================================================

/// 波次撤销时间点纯表示层辅助逻辑（可独立单测）。
enum WaveFlightRecorderPresentation {
    private static let fallbackShortTimeText = "--:--"

    static func anchorKindTitle(_ kind: FlightAnchorKind) -> String {
        switch kind {
        case .waveStart:
            return "本轮动手前"
        case .preCompact:
            return "长对话整理前"
        case .preSubagentMerge:
            return "子任务改动前"
        case .preImmuneAction:
            return "高危拦截前"
        }
    }

    static func anchorDisplayTitle(_ entry: FlightAnchorEntry) -> String {
        switch entry.anchorKind {
        case .waveStart:
            return "本轮动手前"
        case .preCompact:
            return "长对话整理前"
        case .preSubagentMerge:
            if let dotIndex = entry.label.firstIndex(of: "·") {
                let roleSuffix = entry.label[entry.label.index(after: dotIndex)...]
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !roleSuffix.isEmpty {
                    return "「\(roleSuffix)」改动前"
                }
            }
            return "子任务改动前"
        case .preImmuneAction:
            return "高危拦截前"
        }
    }

    static func orderedAnchorsNewestFirst(_ anchors: [FlightAnchorEntry]) -> [FlightAnchorEntry] {
        anchors
            .enumerated()
            .sorted { lhs, rhs in
                if lhs.element.capturedAt != rhs.element.capturedAt {
                    return lhs.element.capturedAt > rhs.element.capturedAt
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    static func distinctSelectableAnchors(
        from anchors: [FlightAnchorEntry],
        maxCount: Int = 3
    ) -> [FlightAnchorEntry] {
        let limit = max(0, maxCount)
        guard limit > 0, !anchors.isEmpty else {
            return []
        }

        let ordered = orderedAnchorsNewestFirst(anchors)
        var deduped: [FlightAnchorEntry] = []
        var shaToIndex: [String: Int] = [:]

        for entry in ordered {
            let sha = entry.treeSha.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !sha.isEmpty else {
                deduped.append(entry)
                continue
            }
            if let existingIndex = shaToIndex[sha] {
                if shouldPreferCandidate(entry, over: deduped[existingIndex]) {
                    deduped[existingIndex] = entry
                }
            } else {
                shaToIndex[sha] = deduped.count
                deduped.append(entry)
            }
        }

        let sortedDeduped = orderedAnchorsNewestFirst(deduped)
        guard sortedDeduped.count > limit else {
            return sortedDeduped
        }

        var capped = Array(sortedDeduped.prefix(limit))
        if let baseWaveStart = sortedDeduped.last(where: { $0.anchorKind == .waveStart }),
           !capped.contains(where: { $0.checkpointId == baseWaveStart.checkpointId }) {
            capped[limit - 1] = baseWaveStart
        }
        return capped
    }

    static func formatShortTime(
        _ epochMs: Double,
        timeZone: TimeZone = .current
    ) -> String {
        guard epochMs.isFinite, epochMs > 0 else {
            return fallbackShortTimeText
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: Date(timeIntervalSince1970: epochMs / 1000.0))
    }

    static func anchorCompactDeltaText(_ entry: FlightAnchorEntry) -> String? {
        guard entry.anchorKind != .waveStart, entry.noCodeDiff != true else {
            return nil
        }
        guard let count = entry.diffFromPrev?.changedFileCount, count > 0 else {
            return nil
        }
        return "改 \(count) 文件"
    }

    private static func shouldPreferCandidate(
        _ candidate: FlightAnchorEntry,
        over current: FlightAnchorEntry
    ) -> Bool {
        let candidateNoDiff = candidate.noCodeDiff == true
        let currentNoDiff = current.noCodeDiff == true

        if candidate.anchorKind == .waveStart && current.anchorKind != .waveStart && currentNoDiff {
            return true
        }
        if current.anchorKind == .waveStart && candidate.anchorKind != .waveStart && candidateNoDiff {
            return false
        }
        if currentNoDiff != candidateNoDiff {
            return !candidateNoDiff
        }
        return false
    }
}
