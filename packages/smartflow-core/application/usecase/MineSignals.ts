/**
 * 用例 · 确定性信号挖掘与 L1/L2/L3 路由
 */
import { routeSignalCandidate, type RouteDecision } from "../../domain/distill.js";
import { mineCorrections, mineTraps, mineWorkflows } from "../../domain/miner.js";
import type { EvidenceBundle, Signal, SignalType } from "../../domain/trace.js";
import type { TraceStore } from "../port/driven/TraceStore.js";

export interface MineOptions {
  projectKey?: string;
  top?: number;
  sinceMs?: number;
  includePool?: boolean;
  showCorrections?: boolean;
}

export interface MinedCandidate {
  signalType: SignalType;
  fingerprint: string;
  projectKey: string | null;
  representativeSignalId: string;
  latestDetectedAt: number;
  occurrenceCount: number;
  distinctSessionCount: number;
  avgConfidence: number;
  decision: RouteDecision;
  sampleSignal: Signal;
}

export interface MineResult {
  durationMs: number;
  scannedSessions: number;
  discovered: {
    trap: number;
    workflow: number;
    correction: number;
    total: number;
  };
  candidates: MinedCandidate[];
  correctionSamples: Signal[];
  allRoutedCount: number;
  pooledCount: number;
}

export class MineSignals {
  constructor(private readonly store: TraceStore) {}

  execute(options: MineOptions = {}): MineResult {
    const start = Date.now();
    const top = options.top ?? 15;
    const sessionsData = this.store.listSessionsWithData({
      projectKey: options.projectKey,
      sinceMs: options.sinceMs,
    });

    const traps = mineTraps(sessionsData);
    const workflows = mineWorkflows(sessionsData);
    const corrections = mineCorrections(sessionsData);

    const allSignals = [...traps, ...workflows, ...corrections];
    if (options.sinceMs == null) {
      this.store.replaceRawSignals(allSignals, options.projectKey);
    } else if (allSignals.length > 0) {
      this.store.upsertSignals(allSignals);
    }

    // Group persisted signals by (signalType, fingerprint) across the scope
    const storedSignals = this.store.listSignals({ projectKey: options.projectKey });
    const grouped = new Map<string, Signal[]>();
    for (const sig of storedSignals) {
      const k = `${sig.signalType}|${sig.fingerprint}`;
      const arr = grouped.get(k) ?? [];
      arr.push(sig);
      grouped.set(k, arr);
    }

    const candidates: MinedCandidate[] = [];
    let pooledCount = 0;

    for (const sigs of grouped.values()) {
      const sorted = [...sigs].sort((a, b) => b.detectedAt - a.detectedAt);
      const rep = sorted[0];
      const existingAsset = this.store.getActiveAssetByFingerprint(rep.fingerprint);
      const decision = routeSignalCandidate({
        signalType: rep.signalType,
        signals: sorted,
        existingAsset,
      });

      if (decision.violatedAssetId && decision.nextViolationCount != null) {
        this.store.markAssetViolated(
          decision.violatedAssetId,
          decision.nextViolationCount,
          rep.detectedAt,
        );
      }

      if (decision.action === "pool") {
        pooledCount++;
        if (!options.includePool) continue;
      }

      const avgConfidence =
        sorted.reduce((sum, s) => sum + s.confidence, 0) / sorted.length;

      candidates.push({
        signalType: rep.signalType,
        fingerprint: rep.fingerprint,
        projectKey: rep.projectKey ?? null,
        representativeSignalId: rep.signalId,
        latestDetectedAt: rep.detectedAt,
        occurrenceCount: decision.gate.totalCount,
        distinctSessionCount: decision.gate.distinctSessions,
        avgConfidence,
        decision,
        sampleSignal: rep,
      });
    }

    // Rank: promoted/actionable first, then distinctSessions * 10 + occurrenceCount * 3 + confidence
    const levelWeight = (c: MinedCandidate): number => {
      if (c.decision.action === "pool") return 0;
      if (c.decision.targetLevel === "L3_HOOK") return 3;
      if (c.decision.targetLevel === "L2_SKILL") return 2;
      return 1;
    };

    candidates.sort((a, b) => {
      const aPromoted = a.decision.action === "pool" ? 0 : 1;
      const bPromoted = b.decision.action === "pool" ? 0 : 1;
      if (aPromoted !== bPromoted) return bPromoted - aPromoted;
      const scoreA =
        a.distinctSessionCount * 20 +
        a.occurrenceCount * 5 +
        levelWeight(a) * 3 +
        a.avgConfidence * 5;
      const scoreB =
        b.distinctSessionCount * 20 +
        b.occurrenceCount * 5 +
        levelWeight(b) * 3 +
        b.avgConfidence * 5;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return b.latestDetectedAt - a.latestDetectedAt;
    });

    const correctionSamples = options.showCorrections
      ? [...corrections]
          .sort((a, b) => {
            const aRework = (a.payload as Record<string, unknown>).isRework ? 1 : 0;
            const bRework = (b.payload as Record<string, unknown>).isRework ? 1 : 0;
            if (bRework !== aRework) return bRework - aRework;
            if (b.confidence !== a.confidence) return b.confidence - a.confidence;
            return b.detectedAt - a.detectedAt;
          })
          .slice(0, 8)
      : [];

    return {
      durationMs: Date.now() - start,
      scannedSessions: sessionsData.length,
      discovered: {
        trap: traps.length,
        workflow: workflows.length,
        correction: corrections.length,
        total: allSignals.length,
      },
      candidates: candidates.slice(0, top),
      correctionSamples,
      allRoutedCount: candidates.filter((c) => c.decision.action !== "pool").length,
      pooledCount,
    };
  }

  inspect(signalId: string): EvidenceBundle | null {
    return this.store.getEvidenceBundle(signalId);
  }
}
