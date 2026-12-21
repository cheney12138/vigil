import Foundation

// ============================================================================
// LegacyHygieneAdapter — 仅用于旧版 daemon 未下发 `SessionHygieneReport.decision`
// 时的隔离兼容适配器；下个小版本可直接整体移除。
//
// 架构红线：主渲染代码（DeliveryHandoffEngine / PulseStore / Views）严禁包含任何
// 业务阈值判断，只允许读取 `SessionHygieneDecision`。
// ============================================================================

public enum LegacyHygieneAdapter {
    public static func synthesizeDecision(
        for report: SessionHygieneReport,
        isRunning: Bool = false,
        isHeadlessOrchestrated: Bool = false,
        coldCacheAlertEnabled: Bool = true
    ) -> SessionHygieneDecision {
        if let decision = report.decision {
            return decision
        }

        if isHeadlessOrchestrated {
            return SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .none,
                severity: .none,
                suppressedReason: .headlessSurface,
                surfaces: SessionHygieneSurfaceFlags(),
                copy: SessionHygieneCopy(),
                evidence: SessionHygieneDecisionEvidence()
            )
        }

        if isRunning {
            return SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .none,
                severity: .none,
                suppressedReason: .runningSilent,
                surfaces: SessionHygieneSurfaceFlags(),
                copy: SessionHygieneCopy(),
                evidence: buildEvidence(for: report)
            )
        }

        let reasonCodes = Set(report.reasons.map(\.reasonCode))
        let alertCodes = Set(report.reasons.filter { $0.severity == "alert" }.map(\.reasonCode))
        let hasColdCacheReason = reasonCodes.contains(.idleCacheCold)
            || report.reasons.contains(where: { $0.code == "idle_cache_cold" })

        if hasColdCacheReason && !report.isRolloverRecommended {
            if !coldCacheAlertEnabled {
                return SessionHygieneDecision(
                    decisionVersion: 1,
                    recommendedAction: .none,
                    severity: .none,
                    primaryReasonCode: .idleCacheCold,
                    suppressedReason: .coldCacheDisabled,
                    surfaces: SessionHygieneSurfaceFlags(),
                    copy: SessionHygieneCopy(),
                    evidence: buildEvidence(for: report)
                )
            }

            let idleLabel = report.idleMinutes.map { "\($0) 分钟" } ?? "较长时间"
            let ctxLabel = formatContextSummary(for: report)
            let explanation = [
                ctxLabel.map { "上下文 \($0)" },
                "已闲置 \(idleLabel)，缓存已过期",
                "开新窗首轮更省更快",
            ].compactMap { $0 }.joined(separator: " · ")

            return SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .newSession,
                severity: .gentle,
                guidanceTier: .rolloverRecommended,
                primaryReasonCode: .idleCacheCold,
                surfaces: SessionHygieneSurfaceFlags(
                    collapsedPill: false,
                    completionPeek: false,
                    runningCardStrip: false,
                    settledCardCallout: true
                ),
                copy: SessionHygieneCopy(
                    badgeTitle: "对话已变冷",
                    cardTitle: "长对话闲置后缓存已失效，开新窗响应更快",
                    compactTitle: "长对话已闲置变冷 · 建议开新窗",
                    explanation: explanation,
                    primaryActionTitle: "复制交接包",
                    secondaryActionTitle: "复制 /compact",
                    evidenceLines: buildEvidenceLines(for: report)
                ),
                evidence: buildEvidence(for: report)
            )
        }

        guard report.isRolloverRecommended else {
            return SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .none,
                severity: report.isWatch ? .passive : .none,
                suppressedReason: report.isWatch ? .belowThreshold : .healthy,
                surfaces: SessionHygieneSurfaceFlags(),
                copy: SessionHygieneCopy(),
                evidence: buildEvidence(for: report)
            )
        }

        let hasDrift = alertCodes.contains(.memoryDriftCompounded) || reasonCodes.contains(.memoryDriftCompounded)
        let hasUnrecoverableFloor = alertCodes.contains(.compactionFloorHigh)
            || reasonCodes.contains(.compactionFloorHigh)
            || (report.postCompactionFloorRatio ?? 0) >= 0.50
        let hasCacheBreakdown = (alertCodes.contains(.cacheThrashing) || reasonCodes.contains(.cacheThrashing))
            && (report.recentCacheHitRatio ?? 1.0) < 0.35

        let primaryReason = report.reasons.first(where: { $0.severity == "alert" })?.reasonCode
            ?? report.reasons.first?.reasonCode
            ?? .unknown

        if hasDrift {
            let explanation = nonEmpty(report.summary)
                ?? "当前会话处于高水位且持续报错循环，建议带交接摘要开新窗继续"
            return SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .newSession,
                severity: .urgent,
                guidanceTier: .urgentRollover,
                primaryReasonCode: .memoryDriftCompounded,
                surfaces: SessionHygieneSurfaceFlags(
                    collapsedPill: false,
                    completionPeek: true,
                    runningCardStrip: false,
                    settledCardCallout: true
                ),
                copy: SessionHygieneCopy(
                    badgeTitle: "建议开新窗",
                    cardTitle: "高水位叠加连续报错循环，建议带交接包切新会话",
                    compactTitle: "连续报错叠加高水位 · 建议开新窗",
                    explanation: explanation,
                    primaryActionTitle: "复制交接包",
                    secondaryActionTitle: "仍试 /compact",
                    evidenceLines: buildEvidenceLines(for: report)
                ),
                evidence: buildEvidence(for: report)
            )
        }

        if hasUnrecoverableFloor || hasCacheBreakdown {
            let cardTitle: String = hasUnrecoverableFloor
                ? "压缩后残留底噪依然偏高，再 /compact 难腾空间"
                : "缓存持续失效每轮重算，建议开新窗恢复速度"
            let compactTitle: String = hasUnrecoverableFloor
                ? "压缩残留过高 · 建议开新窗"
                : "缓存持续失效 · 建议开新窗"
            let explanation = nonEmpty(report.summary) ?? nonEmpty(report.headline) ?? cardTitle
            return SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .newSession,
                severity: .advisory,
                guidanceTier: .rolloverRecommended,
                primaryReasonCode: primaryReason,
                surfaces: SessionHygieneSurfaceFlags(
                    collapsedPill: false,
                    completionPeek: true,
                    runningCardStrip: false,
                    settledCardCallout: true
                ),
                copy: SessionHygieneCopy(
                    badgeTitle: "建议开新窗",
                    cardTitle: cardTitle,
                    compactTitle: compactTitle,
                    explanation: explanation,
                    primaryActionTitle: "复制交接包",
                    secondaryActionTitle: "仍试 /compact",
                    evidenceLines: buildEvidenceLines(for: report)
                ),
                evidence: buildEvidence(for: report)
            )
        }

        // 默认优先 /compact（不因图片数量或压缩次数强推废弃会话，且绝不无中生有「图片」字样）
        let hasImages = (report.activeWindowImageCount ?? 0) > 0 || reasonCodes.contains(.multimodalBloat)
        let cardTitle: String = {
            if hasImages {
                return "当前上下文与图片负载偏高，可先 /compact 压缩释放空间"
            }
            if let ctx = formatContextSummary(for: report) {
                return "上下文已用 \(ctx)，可先 /compact 压缩释放空间"
            }
            return "上下文负载偏高，可先 /compact 压缩释放空间"
        }()
        let explanation = nonEmpty(report.summary) ?? nonEmpty(report.headline) ?? cardTitle

        return SessionHygieneDecision(
            decisionVersion: 1,
            recommendedAction: .compact,
            severity: .advisory,
            guidanceTier: .compactRecoverable,
            primaryReasonCode: primaryReason,
            surfaces: SessionHygieneSurfaceFlags(
                collapsedPill: false,
                completionPeek: false,
                runningCardStrip: false,
                settledCardCallout: true
            ),
            copy: SessionHygieneCopy(
                badgeTitle: "可先 /compact",
                cardTitle: cardTitle,
                compactTitle: "可先 /compact 释放空间",
                explanation: explanation,
                primaryActionTitle: "复制 /compact",
                secondaryActionTitle: "复制交接包",
                evidenceLines: buildEvidenceLines(for: report)
            ),
            evidence: buildEvidence(for: report)
        )
    }

    private static func buildEvidence(for report: SessionHygieneReport) -> SessionHygieneDecisionEvidence {
        var metrics: [String: Double] = [:]
        if let ratio = report.contextFillRatio, ratio.isFinite {
            metrics["contextFillRatio"] = ratio
        }
        if let floor = report.postCompactionFloorRatio, floor.isFinite {
            metrics["postCompactionFloorRatio"] = floor
        }
        if let cacheHit = report.recentCacheHitRatio, cacheHit.isFinite {
            metrics["recentCacheHitRatio"] = cacheHit
        }
        if let images = report.activeWindowImageCount {
            metrics["activeWindowImageCount"] = Double(images)
        }
        if let latency = report.recentMedianLatencyMs {
            metrics["recentMedianLatencyMs"] = Double(latency)
        }
        metrics["compactionCount"] = Double(report.compactionCount)
        return SessionHygieneDecisionEvidence(metrics: metrics, thresholds: [:])
    }

    private static func buildEvidenceLines(for report: SessionHygieneReport) -> [SessionHygieneEvidenceLine] {
        var lines: [SessionHygieneEvidenceLine] = []
        if let ctx = formatContextSummary(for: report) {
            let ratio = report.contextFillRatio ?? 0
            lines.append(SessionHygieneEvidenceLine(
                label: "当前上下文占用",
                current: ctx,
                threshold: "≥ 85%",
                triggered: ratio >= 0.85
            ))
        }
        if let floorRatio = report.postCompactionFloorRatio, report.compactionCount > 0 {
            let floorPct = Int((max(0, min(1, floorRatio)) * 100).rounded())
            let currentText: String = {
                if let tokens = report.postCompactionFloorTokens, tokens > 0 {
                    return "\(formatTokens(tokens)) (\(floorPct)%)"
                }
                return "\(floorPct)%"
            }()
            lines.append(SessionHygieneEvidenceLine(
                label: "上次压缩后底噪",
                current: currentText,
                threshold: "≥ 50%",
                triggered: floorRatio >= 0.50
            ))
        }
        if let cacheHit = report.recentCacheHitRatio {
            let pct = Int((max(0, min(1, cacheHit)) * 100).rounded())
            lines.append(SessionHygieneEvidenceLine(
                label: "近期缓存命中率",
                current: "\(pct)%",
                threshold: "< 35%",
                triggered: cacheHit < 0.35
            ))
        }
        if let images = report.activeWindowImageCount, images > 0 {
            lines.append(SessionHygieneEvidenceLine(
                label: "活跃窗口图片",
                current: "\(images) 张",
                threshold: "≥ 8 张",
                triggered: images >= 8
            ))
        }
        if let latencyMs = report.recentMedianLatencyMs, latencyMs > 0 {
            let seconds = String(format: "%.1fs", Double(latencyMs) / 1000.0)
            lines.append(SessionHygieneEvidenceLine(
                label: "近几步首字响应",
                current: seconds,
                threshold: "≥ 12.0s",
                triggered: latencyMs >= 12_000
            ))
        }
        return lines
    }

    private static func formatContextSummary(for report: SessionHygieneReport) -> String? {
        if let latest = report.latestContextTokens,
           latest > 0,
           let window = report.contextWindowTokens,
           window > 0 {
            let ratio = report.contextFillRatio ?? (Double(latest) / Double(window))
            let pct = Int((max(0, min(1, ratio)) * 100).rounded())
            return "\(formatTokens(latest))/\(formatTokens(window)) (\(pct)%)"
        }
        if let ratio = report.contextFillRatio, ratio.isFinite, ratio > 0 {
            let pct = Int((max(0, min(1, ratio)) * 100).rounded())
            return "\(pct)%"
        }
        if let latest = report.latestContextTokens, latest > 0 {
            return formatTokens(latest)
        }
        return nil
    }

    private static func formatTokens(_ tokens: Int) -> String {
        let clamped = max(0, tokens)
        if clamped >= 1_000_000_000 {
            if clamped % 1_000_000_000 == 0 {
                return "\(clamped / 1_000_000_000)B"
            }
            return String(format: "%.1fB", locale: Locale(identifier: "en_US_POSIX"), Double(clamped) / 1_000_000_000.0)
        }
        if clamped >= 1_000_000 {
            if clamped % 1_000_000 == 0 {
                return "\(clamped / 1_000_000)M"
            }
            return String(format: "%.1fM", locale: Locale(identifier: "en_US_POSIX"), Double(clamped) / 1_000_000.0)
        }
        if clamped >= 1_000 {
            return "\(Int(round(Double(clamped) / 1_000.0)))K"
        }
        return "\(clamped)"
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
