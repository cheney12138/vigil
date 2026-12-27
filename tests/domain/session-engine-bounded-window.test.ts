import { describe, expect, it } from 'vitest';

import { SessionEngine } from '../../src/domain/index.js';
import type { FactEvent, SemanticAnnotation } from '../../src/domain/types.js';

const BASE_TS = 1_740_000_000_000;

interface SyntheticSessionResult {
  readonly facts: FactEvent[];
  readonly earlyExploredFactId: string;
  readonly earlyReadTarget: string;
  readonly lateSameDirMutatePath: string;
  readonly firstPromptText: string;
}

/**
 * Generates ~2,500 deterministic facts across 60 turns (~41-42 facts/turn),
 * including early directory exploration, multi-episode turns (explore -> mutate -> verify),
 * periodic compactions, token/cache/latency telemetry, and image reads.
 */
function build2500FactSession(): SyntheticSessionResult {
  const facts: FactEvent[] = [];
  let seq = 0;
  let callSeq = 0;
  let ts = BASE_TS;

  const nextId = (): string => {
    seq += 1;
    return `bw-${seq}`;
  };
  const stepTs = (deltaMs = 1_500): number => {
    ts += deltaMs;
    return ts;
  };

  const firstPromptText = 'Refactor legacy auth module and preserve invariants';
  const earlyReadTarget = 'src/legacy-auth/token-store.ts';
  const lateSameDirMutatePath = 'src/legacy-auth/session-guard.ts';

  facts.push({
    id: nextId(),
    parentId: null,
    ts: stepTs(1_000),
    kind: 'session_meta',
    sessionId: 'sess-bounded-2500',
    cwd: '/work/vigil',
    agentType: 'claude-code',
  });

  let earlyExploredFactId = '';
  const totalTurns = 60;

  for (let turn = 0; turn < totalTurns; turn += 1) {
    const promptText = turn === 0 ? firstPromptText : `Turn ${turn + 1}: implement slice ${turn}`;
    facts.push({
      id: nextId(),
      parentId: null,
      ts: stepTs(5_000),
      kind: 'user_prompt',
      text: promptText,
      ...(turn === 0 ? { imageCount: 1 } : {}),
    });

    // 18 action pairs = 36 facts + prompt + 2 compactions + notes ~= 41-42 facts per turn => ~2,500 total.
    // Episode 1: inspect (3 pairs = 6 facts)
    for (let i = 0; i < 3; i += 1) {
      callSeq += 1;
      const callId = `c-${callSeq}`;
      const targetPath =
        turn === 0 && i === 0
          ? earlyReadTarget
          : `src/mod-${turn % 5}/file-${i}.ts`;
      const startId = nextId();
      if (turn === 0 && i === 0) {
        earlyExploredFactId = startId;
      }
      facts.push({
        id: startId,
        parentId: null,
        ts: stepTs(800),
        kind: 'action_started',
        callId,
        tool: 'read_file',
        category: 'inspect',
        targetPath,
        readRange: `${i * 10 + 1}-${i * 10 + 20}`,
      });
      facts.push({
        id: nextId(),
        parentId: null,
        ts: stepTs(400),
        kind: 'action_finished',
        callId,
        tool: 'read_file',
        isError: false,
      });
    }

    // Episode 2: mutate (2 pairs = 4 facts)
    for (let m = 0; m < 2; m += 1) {
      callSeq += 1;
      const callId = `c-${callSeq}`;
      // On turn 50 (well past fact #1500), mutate inside the dir explored at fact #3!
      const targetPath =
        turn === 50 && m === 0
          ? lateSameDirMutatePath
          : `src/mod-${turn % 5}/file-${m}.ts`;
      facts.push({
        id: nextId(),
        parentId: null,
        ts: stepTs(1_000),
        kind: 'action_started',
        callId,
        tool: 'edit_file',
        category: 'mutate',
        targetPath,
        addedLines: 4,
        removedLines: 1,
      });
      facts.push({
        id: nextId(),
        parentId: null,
        ts: stepTs(300),
        kind: 'action_finished',
        callId,
        tool: 'edit_file',
        isError: false,
      });
    }

    // Episode 3: verify (1 pair = 2 facts)
    callSeq += 1;
    const verifyCallId = `c-${callSeq}`;
    facts.push({
      id: nextId(),
      parentId: null,
      ts: stepTs(1_200),
      kind: 'action_started',
      callId: verifyCallId,
      tool: 'bash',
      category: 'verify',
      command: 'npm run typecheck',
    });
    facts.push({
      id: nextId(),
      parentId: null,
      ts: stepTs(1_500),
      kind: 'action_finished',
      callId: verifyCallId,
      tool: 'bash',
      isError: false,
      outputSummary: 'tsc passed',
    });

    // Additional inspect/probe/mutate/verify cycle in the same turn to reach ~42 facts/turn (2,500+ total)
    for (let k = 0; k < 14; k += 1) {
      callSeq += 1;
      const callId = `c-${callSeq}`;
      const isVerify = k === 13;
      const isMutate = k >= 10 && k < 13;
      const category = isVerify ? 'verify' : isMutate ? 'mutate' : 'inspect';
      facts.push({
        id: nextId(),
        parentId: null,
        ts: stepTs(700),
        kind: 'action_started',
        callId,
        tool: isVerify ? 'bash' : isMutate ? 'edit_file' : 'read_file',
        category,
        ...(isVerify
          ? { command: 'npx vitest run' }
          : { targetPath: `src/mod-${turn % 5}/sub-${k % 3}.ts`, readRange: `1-${k + 5}` }),
      });
      facts.push({
        id: nextId(),
        parentId: null,
        ts: stepTs(300),
        kind: 'action_finished',
        callId,
        tool: isVerify ? 'bash' : isMutate ? 'edit_file' : 'read_file',
        isError: false,
      });
    }

    // Emit compaction on turns 15 and 35 BEFORE the assistant note so postCompactionFloorTokens captures the next note.
    if (turn === 15 || turn === 35) {
      facts.push({
        id: nextId(),
        parentId: null,
        ts: stepTs(1_000),
        kind: 'compaction',
        tokensBefore: 165_000,
        summarySnippet: `compacted at turn ${turn + 1}`,
      });
    }

    // Assistant note with explicit latency, token, and cache telemetry
    const baseCtx = turn < 15 ? 40_000 + turn * 4_000 : turn < 35 ? 72_000 + (turn - 15) * 3_500 : 84_000 + (turn - 35) * 3_000;
    const responseDurationMs = turn < 4 ? 2_200 + turn * 100 : 4_500 + turn * 80;
    facts.push({
      id: nextId(),
      parentId: null,
      ts: stepTs(1_000),
      kind: 'assistant_note',
      text: `Completed turn ${turn + 1} cleanly.`,
      hasThinking: false,
      stopReason: 'end_turn',
      model: 'claude-sonnet-4-6',
      modelContextWindow: 200_000,
      outputTokens: 180,
      totalTokens: baseCtx + 180,
      uncachedInputTokens: 4_000,
      cacheReadTokens: baseCtx - 4_000,
      responseDurationMs,
    });
  }

  return {
    facts,
    earlyExploredFactId,
    earlyReadTarget,
    lateSameDirMutatePath,
    firstPromptText,
  };
}

describe('SessionEngine bounded sliding window & immutable baseline folding (Phase 4.2)', () => {
  it('bounds ledger <= 600 facts and closed episodes <= 40 over 2,500 facts across 60 turns while matching unbounded hygiene telemetry', () => {
    const { facts, earlyExploredFactId, firstPromptText } = build2500FactSession();
    expect(facts.length).toBeGreaterThanOrEqual(2500);

    const reference = new SessionEngine({
      maxActiveLedgerFacts: Number.POSITIVE_INFINITY,
      maxClosedEpisodes: Number.POSITIVE_INFINITY,
      anomalyWindowSize: Number.POSITIVE_INFINITY,
    });
    reference.appendAll(facts);
    const refProjection = reference.getProjection();

    const bounded = new SessionEngine();
    const startMs = performance.now();
    for (const fact of facts) {
      bounded.append(fact);
    }
    const elapsedMs = performance.now() - startMs;

    const boundedProjection = bounded.getProjection();

    // 1. Memory bounds strictly enforced
    expect(bounded.getFacts().length).toBeLessThanOrEqual(600);
    expect(bounded.getArchivedFactCount()).toBeGreaterThan(1800);
    // closed <= 40 (+ at most 1 current episode if still open)
    const closedCount = boundedProjection.episodes.filter((ep) => ep.endedAt !== undefined).length;
    expect(closedCount).toBeLessThanOrEqual(40);
    expect(bounded.getArchivedEpisodeCount()).toBeGreaterThan(100);

    // 2. Identity & firstPrompt preserved
    expect(boundedProjection.sessionId).toBe('sess-bounded-2500');
    expect(boundedProjection.agentType).toBe('claude-code');
    expect(boundedProjection.cwd).toBe('/work/vigil');
    expect(boundedProjection.firstPrompt).toBe(firstPromptText);
    expect(bounded.getFirstPrompt()).toBe(firstPromptText);
    expect(boundedProjection.currentTurnPrompt).toBe('Turn 60: implement slice 59');

    // 3. Hygiene telemetry matches unbounded reference run identically
    expect(boundedProjection.hygieneTelemetry).toEqual(refProjection.hygieneTelemetry);
    expect(boundedProjection.hygieneTelemetry?.turnCount).toBe(60);
    expect(boundedProjection.hygieneTelemetry?.compactionCount).toBe(2);
    expect(boundedProjection.hygieneTelemetry?.postCompactionFloorTokens).toBe(84_000);
    expect(boundedProjection.hygieneTelemetry?.earlyMedianLatencyMs).toBe(
      refProjection.hygieneTelemetry?.earlyMedianLatencyMs,
    );
    expect(boundedProjection.hygieneTelemetry?.sessionAgeHours).toBe(
      refProjection.hygieneTelemetry?.sessionAgeHours,
    );

    // 4. Retained turns keep exact 0-based turnIndex alignment (turns end at turn-60, turnIndex 59)
    const lastTurn = boundedProjection.turns[boundedProjection.turns.length - 1];
    expect(lastTurn?.turnIndex).toBe(59);
    expect(lastTurn?.id).toBe('turn-60');
    expect(lastTurn?.deliveryReceipt?.verdict).toBe('verified_pass');

    // 5. ruleScopeDrift does NOT false-positive on directory explored 1,500+ facts earlier
    expect(boundedProjection.alerts.some((alert) => alert.code === 'scope_drift')).toBe(false);
    expect(bounded.getFactById(earlyExploredFactId)).toBeUndefined();

    // 6. Summary counters stay exact across full 2,500 facts
    expect(boundedProjection.summary.totalFacts).toBe(refProjection.summary.totalFacts);
    expect(boundedProjection.summary.totalTurns).toBe(60);
    expect(boundedProjection.summary.compactionCount).toBe(2);

    // 7. Performance: O(N * W) completes well under 500ms
    expect(elapsedMs).toBeLessThan(500);
  });

  it('distinguishes archived explored directories from truly unexplored drift directories after 1,500+ facts', () => {
    const { facts } = build2500FactSession();
    const engine = new SessionEngine();
    engine.appendAll(facts);

    // Confirm no scope_drift yet despite mutating `src/legacy-auth/session-guard.ts` on turn 50
    expect(engine.getProjection().alerts.some((a) => a.code === 'scope_drift')).toBe(false);

    // Now mutate 3 genuinely unexplored directories in a new turn -> scope_drift SHOULD trigger
    let ts = BASE_TS + 9_000_000;
    engine.append({
      id: 'drift-prompt',
      parentId: null,
      ts: (ts += 1_000),
      kind: 'user_prompt',
      text: 'Touch new directories',
    });
    for (const dir of ['src/unexplored-a/x.ts', 'src/unexplored-b/y.ts', 'src/unexplored-c/z.ts']) {
      const callId = `drift-${dir}`;
      engine.append({
        id: `${callId}-s`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_started',
        callId,
        tool: 'edit_file',
        category: 'mutate',
        targetPath: dir,
      });
      engine.append({
        id: `${callId}-f`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_finished',
        callId,
        tool: 'edit_file',
        isError: false,
      });
    }
    expect(engine.getProjection().alerts.some((a) => a.code === 'scope_drift')).toBe(true);
  });

  it('memoizes getProjection() when no new facts arrive and invalidates immediately on append()', () => {
    const { facts } = build2500FactSession();
    const engine = new SessionEngine();
    engine.appendAll(facts.slice(0, 120));

    const p1 = engine.getProjection();
    const p2 = engine.getProjection();
    expect(p2).toBe(p1);

    engine.append(facts[120]!);
    const p3 = engine.getProjection();
    expect(p3).not.toBe(p1);
    expect(p3.summary.totalFacts).toBe(121);
  });

  it('preserves verifyAnnotation integrity for annotations citing evicted facts', () => {
    const { facts, earlyExploredFactId } = build2500FactSession();
    const engine = new SessionEngine();

    // Feed first 30 facts and attach an annotation citing `earlyExploredFactId` BEFORE eviction
    engine.appendAll(facts.slice(0, 30));
    const earlyEpisode = engine.getProjection().episodes[0]!;
    const preEvictionAnn: SemanticAnnotation = {
      id: 'ann-early-pinned',
      targetEpisodeId: earlyEpisode.id,
      verdict: 'grounded_progress',
      confidence: 'high',
      citedFactIds: [earlyExploredFactId],
      verificationStatus: 'pending',
      oneLineSummary: 'Initial exploration grounded',
      createdAt: BASE_TS + 10_000,
    };
    const attachedBefore = engine.attachAnnotation(preEvictionAnn);
    expect(attachedBefore.verificationStatus).toBe('accepted');

    // Feed all remaining facts so `earlyExploredFactId` is evicted from active ledger
    engine.appendAll(facts.slice(30));
    expect(engine.getFacts().some((f) => f.id === earlyExploredFactId)).toBe(false);

    // Pinned fact remains retrievable and re-verifying the annotation does not falsely reject it
    expect(engine.getFactById(earlyExploredFactId)?.id).toBe(earlyExploredFactId);
    const reVerified = engine.attachAnnotation({
      ...preEvictionAnn,
      oneLineSummary: 'Updated summary after eviction',
    });
    expect(reVerified.verificationStatus).toBe('accepted');

    // Also: attaching a brand new annotation citing a different evicted fact (never previously pinned)
    const evictedUncitedFactId = facts[10]!.id;
    expect(engine.getFactById(evictedUncitedFactId)).toBeUndefined();
    const postEvictionAnn = engine.attachAnnotation({
      id: 'ann-post-evict-known',
      targetEpisodeId: earlyEpisode.id,
      verdict: 'speculative_guessing',
      confidence: 'medium',
      citedFactIds: [evictedUncitedFactId],
      verificationStatus: 'pending',
      oneLineSummary: 'References archived fact ID',
      createdAt: BASE_TS + 20_000,
    });
    expect(postEvictionAnn.verificationStatus).toBe('accepted');

    // True hallucinated ID is still rejected
    const hallucinated = engine.attachAnnotation({
      id: 'ann-hallucinated',
      targetEpisodeId: earlyEpisode.id,
      verdict: 'speculative_guessing',
      confidence: 'low',
      citedFactIds: ['nonexistent-fact-99999'],
      verificationStatus: 'pending',
      oneLineSummary: 'Hallucinated citation',
      createdAt: BASE_TS + 30_000,
    });
    expect(hallucinated.verificationStatus).toBe('rejected_hallucination');
  });

  it('never evicts facts belonging to the current active turn unless that single turn exceeds maxActiveLedgerFacts', () => {
    const engine = new SessionEngine({ maxActiveLedgerFacts: 50, maxClosedEpisodes: 10 });
    const facts: FactEvent[] = [];
    let ts = BASE_TS;

    // Turn 1: 40 facts (settled)
    facts.push({ id: 't1-p', parentId: null, ts: (ts += 1_000), kind: 'user_prompt', text: 'turn 1' });
    for (let i = 0; i < 19; i += 1) {
      const callId = `t1-c${i}`;
      facts.push({
        id: `t1-s${i}`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_started',
        callId,
        tool: 'read_file',
        category: 'inspect',
        targetPath: `src/a-${i}.ts`,
      });
      facts.push({
        id: `t1-f${i}`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_finished',
        callId,
        tool: 'read_file',
        isError: false,
      });
    }
    facts.push({ id: 't1-end', parentId: null, ts: (ts += 500), kind: 'assistant_note', text: 'done', hasThinking: false, stopReason: 'end_turn' });

    // Turn 2: 30 facts (current active turn, < 50)
    facts.push({ id: 't2-p', parentId: null, ts: (ts += 1_000), kind: 'user_prompt', text: 'turn 2 active' });
    for (let i = 0; i < 14; i += 1) {
      const callId = `t2-c${i}`;
      facts.push({
        id: `t2-s${i}`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_started',
        callId,
        tool: 'read_file',
        category: 'inspect',
        targetPath: `src/b-${i}.ts`,
      });
      facts.push({
        id: `t2-f${i}`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_finished',
        callId,
        tool: 'read_file',
        isError: false,
      });
    }
    facts.push({ id: 't2-img', parentId: null, ts: (ts += 500), kind: 'action_started', callId: 't2-img-c', tool: 'read_file', category: 'inspect', targetPath: 'assets/screen.png' });

    engine.appendAll(facts);
    const retained = engine.getFacts();
    expect(retained.length).toBe(50);
    // Every single fact of turn 2 (30 facts) MUST still be in retained ledger
    expect(retained.some((f) => f.id === 't2-p')).toBe(true);
    expect(retained.some((f) => f.id === 't2-img')).toBe(true);

    // Now grow turn 2 into a gigantic single turn (> 50 facts): opening prompt `t2-p` + trailing 49 facts must stay!
    for (let i = 14; i < 40; i += 1) {
      const callId = `t2-c${i}`;
      engine.append({
        id: `t2-s${i}`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_started',
        callId,
        tool: 'read_file',
        category: 'inspect',
        targetPath: i === 20 ? 'assets/mid.png' : `src/b-${i}.ts`,
      });
      engine.append({
        id: `t2-f${i}`,
        parentId: null,
        ts: (ts += 500),
        kind: 'action_finished',
        callId,
        tool: 'read_file',
        isError: false,
      });
    }
    const giantRetained = engine.getFacts();
    expect(giantRetained.length).toBe(50);
    expect(giantRetained[0]?.id).toBe('t2-p');
    expect(giantRetained[giantRetained.length - 1]?.id).toBe('t2-f39');
    // Pre-compaction image count across evicted + retained facts remains exact (2 images)
    expect(engine.getProjection().hygieneTelemetry?.activeWindowImageCount).toBe(2);
  });

  it('ignores duplicate fact IDs even after eviction and resets cleanly', () => {
    const { facts } = build2500FactSession();
    const engine = new SessionEngine();
    engine.appendAll(facts);
    const totalBeforeDup = engine.getProjection().summary.totalFacts;

    // Re-appending evicted fact #0 must be ignored as idempotent
    engine.append(facts[0]!);
    engine.append(facts[100]!);
    expect(engine.getProjection().summary.totalFacts).toBe(totalBeforeDup);

    engine.reset();
    const empty = engine.getProjection();
    expect(engine.getFacts()).toHaveLength(0);
    expect(engine.getArchivedFactCount()).toBe(0);
    expect(engine.getArchivedEpisodeCount()).toBe(0);
    expect(engine.getFirstPrompt()).toBeUndefined();
    expect(empty.firstPrompt).toBeUndefined();
    expect(empty.summary.totalFacts).toBe(0);
  });

  it('caps retained annotations at 200 (keeping newest) and pinnedFactsById at 256', () => {
    const engine = new SessionEngine({ maxActiveLedgerFacts: 400, maxClosedEpisodes: 50 });
    const facts: FactEvent[] = [
      { id: 'meta-1', parentId: null, ts: BASE_TS, kind: 'session_meta', sessionId: 'sess-cap', cwd: '/work/vigil', agentType: 'claude-code' },
    ];
    for (let i = 0; i < 320; i += 1) {
      facts.push({
        id: `cap-f-${i}`,
        parentId: null,
        ts: BASE_TS + i + 1,
        kind: 'action_started',
        callId: `cap-c-${i}`,
        tool: 'read_file',
        category: 'inspect',
        targetPath: `src/f-${i}.ts`,
      });
    }
    engine.appendAll(facts);

    const targetEpisodeId = engine.getProjection().episodes[0]!.id;
    for (let i = 0; i < 300; i += 1) {
      engine.attachAnnotation({
        id: `ann-cap-${i}`,
        targetEpisodeId,
        verdict: 'grounded_progress',
        confidence: 'medium',
        citedFactIds: [`cap-f-${i}`],
        verificationStatus: 'pending',
        oneLineSummary: `summary ${i}`,
        createdAt: BASE_TS + 1_000 + i,
      });
    }

    const projection = engine.getProjection();
    expect(projection.annotations).toHaveLength(200);
    expect(projection.annotations[0]?.id).toBe('ann-cap-100');
    expect(projection.annotations[199]?.id).toBe('ann-cap-299');

    // Push more facts to evict cap-f-0..cap-f-299 from active ledger.
    const more: FactEvent[] = [];
    for (let i = 320; i < 820; i += 1) {
      more.push({
        id: `cap-f-${i}`,
        parentId: null,
        ts: BASE_TS + 2_000 + i,
        kind: 'action_started',
        callId: `cap-c-${i}`,
        tool: 'read_file',
        category: 'inspect',
        targetPath: `src/f-${i}.ts`,
      });
    }
    engine.appendAll(more);

    // Oldest uncited pinned facts (e.g. cap-f-0) must have been evicted, newest cited facts stay.
    expect(engine.getFactById('cap-f-0')).toBeUndefined();
    expect(engine.getFactById('cap-f-299')?.id).toBe('cap-f-299');

    // Hard check: pinnedFactsById size must be <= 256.
    const pinnedCount = Array.from({ length: 300 }, (_, i) => engine.getFactById(`cap-f-${i}`)).filter(
      (f) => f !== undefined,
    ).length;
    expect(pinnedCount).toBeLessThanOrEqual(256);
  });
});
