import { describe, expect, it } from 'vitest';

import {
  SessionEngine,
  buildSteeringGuidance,
  buildTurnProjections,
  computeTurnContentHash,
  verifyAnnotation,
} from '../../src/domain/index.js';
import type {
  ActionCategory,
  Episode,
  FactEvent,
  RuleAlert,
  RuleAlertCode,
  SemanticAnnotation,
  TurnProjection,
} from '../../src/domain/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function episodeFixture(overrides: Partial<Episode> & { id: string }): Episode {
  return {
    turnIndex: 0,
    phase: 'mutating',
    startedAt: 0,
    factIds: [],
    actionCount: 0,
    toolsUsed: {},
    evidenceLevel: 'static_only',
    touchedFiles: [],
    inspectedFiles: [],
    probeCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    mutationCount: 0,
    ruleAlerts: [],
    ...overrides,
  };
}

function alertFixture(
  overrides: Partial<RuleAlert> & { id: string; code: RuleAlertCode; episodeId: string },
): RuleAlert {
  return {
    severity: 'watch',
    title: 'title',
    detail: 'detail',
    factIds: [],
    metricValue: 1,
    threshold: 1,
    detectedAt: 0,
    ...overrides,
  };
}

function annotationFixture(
  overrides: Partial<SemanticAnnotation> & { id: string },
): SemanticAnnotation {
  return {
    targetEpisodeId: 'ep-0-1',
    verdict: 'grounded_progress',
    confidence: 'medium',
    citedFactIds: [],
    verificationStatus: 'pending',
    oneLineSummary: 'summary',
    createdAt: 0,
    ...overrides,
  };
}

class FactBuilder {
  readonly facts: FactEvent[] = [];
  private t = 1_000;
  private n = 0;
  private callSeq = 0;

  private nextId(): string {
    this.n += 1;
    return `f${this.n}`;
  }

  private nextTs(): number {
    this.t += 1_000;
    return this.t;
  }

  prompt(text: string): this {
    this.facts.push({ id: this.nextId(), parentId: null, ts: this.nextTs(), kind: 'user_prompt', text });
    return this;
  }

  action(
    options: {
      tool: string;
      category: ActionCategory;
      targetPath?: string;
      command?: string;
    },
    isError = false,
  ): this {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_started',
      callId,
      tool: options.tool,
      category: options.category,
      ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_finished',
      callId,
      tool: options.tool,
      isError,
    });
    return this;
  }
}

function factsByIdOf(facts: readonly FactEvent[]): Map<string, FactEvent> {
  return new Map(facts.map((fact) => [fact.id, fact]));
}

/** Episodes for one turn: mutate -> mutate -> verify (loop closed within the turn). */
function closedLoopEpisodes(): Episode[] {
  return [
    episodeFixture({
      id: 'ep-0-1',
      phase: 'exploring',
      actionCount: 2,
      inspectedFiles: ['src/a.ts'],
      toolsUsed: { read: 2 },
      startedAt: 100,
      endedAt: 200,
    }),
    episodeFixture({
      id: 'ep-0-2',
      phase: 'mutating',
      actionCount: 2,
      mutationCount: 2,
      touchedFiles: ['src/a.ts'],
      toolsUsed: { edit: 2 },
      startedAt: 200,
      endedAt: 300,
    }),
    episodeFixture({
      id: 'ep-0-3',
      phase: 'mutating',
      actionCount: 1,
      mutationCount: 1,
      touchedFiles: ['src/a.ts', 'src/b.ts'],
      toolsUsed: { edit: 1 },
      startedAt: 300,
      endedAt: 400,
    }),
    episodeFixture({
      id: 'ep-0-4',
      phase: 'verifying',
      actionCount: 1,
      verifyPassCount: 1,
      toolsUsed: { bash: 1 },
      startedAt: 400,
      endedAt: 500,
    }),
  ];
}

// ---------------------------------------------------------------------------
// Turn projection aggregation
// ---------------------------------------------------------------------------

describe('buildTurnProjections', () => {
  it('folds multiple micro episodes into one turn and merges adjacent same phases', () => {
    const turns = buildTurnProjections(
      closedLoopEpisodes(),
      new Map([[0, '  修复登录\n\n报错   ']]),
      [],
    );

    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.id).toBe('turn-1');
    expect(turn.turnIndex).toBe(0);
    expect(turn.userPrompt).toBe('修复登录 报错');
    expect(turn.isRunning).toBe(false);
    expect(turn.endedAt).toBe(500);
    expect(turn.actionCount).toBe(6);
    expect(turn.mutationCount).toBe(3);
    expect(turn.verifyPassCount).toBe(1);
    expect(turn.verifyFailCount).toBe(0);
    expect(turn.dominantPhase).toBe('mutating');
    expect(turn.episodeIds).toEqual(['ep-0-1', 'ep-0-2', 'ep-0-3', 'ep-0-4']);
    expect(turn.representativeEpisodeId).toBe('ep-0-3');
    expect(turn.toolsUsed).toEqual({ read: 2, edit: 3, bash: 1 });
    expect(turn.touchedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(turn.inspectedFiles).toEqual(['src/a.ts']);
    expect(turn.activeAlertCount).toBe(0);

    // exploring, mutating (2 merged), verifying
    expect(turn.microSteps).toHaveLength(3);
    expect(turn.microSteps.map((step) => step.phase)).toEqual([
      'exploring',
      'mutating',
      'verifying',
    ]);
    const merged = turn.microSteps[1]!;
    expect(merged.actionCount).toBe(3);
    expect(merged.mutationCount).toBe(3);
    expect(merged.verifyPassCount).toBe(0);
  });

  it('sorts turns by turnIndex and drops empty closed shells', () => {
    const episodes = [
      episodeFixture({ id: 'ep-1-1', turnIndex: 1, phase: 'verifying', actionCount: 1, verifyPassCount: 1, startedAt: 900, endedAt: 950 }),
      episodeFixture({ id: 'ep-0-1', turnIndex: 0, phase: 'mutating', actionCount: 1, mutationCount: 1, startedAt: 100, endedAt: 150 }),
      // Empty shell: closed with zero actions -> must never surface as a turn.
      episodeFixture({ id: 'ep-0-shell', turnIndex: 0, actionCount: 0, startedAt: 150, endedAt: 160 }),
      episodeFixture({ id: 'ep-2-shell', turnIndex: 2, actionCount: 0, startedAt: 160, endedAt: 170 }),
    ];

    const turns = buildTurnProjections(episodes, new Map(), []);
    expect(turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2']);
    expect(turns[0]!.episodeIds).toEqual(['ep-0-1']);
    expect(turns.map((turn) => turn.userPrompt)).toEqual(['', '']);
  });

  it('marks an open turn as running and truncates long prompts to 300 chars', () => {
    const longPrompt = `${'改'.repeat(320)}\n\n第二段`;
    const turns = buildTurnProjections(
      [
        episodeFixture({
          id: 'ep-0-1',
          phase: 'mutating',
          actionCount: 1,
          mutationCount: 1,
          startedAt: 10,
          endedAt: 20,
        }),
        episodeFixture({ id: 'ep-0-2', phase: 'verifying', actionCount: 1, startedAt: 20 }),
      ],
      new Map([[0, longPrompt]]),
      [],
    );

    const turn = turns[0]!;
    expect(turn.isRunning).toBe(true);
    expect(turn.endedAt).toBeUndefined();
    expect(turn.userPrompt.length).toBe(300);
    expect(turn.userPrompt).not.toContain('\n');
    expect(turn.dominantPhase).toBe('mutating');
  });
});

// ---------------------------------------------------------------------------
// Turn-level evidence level
// ---------------------------------------------------------------------------

describe('turn evidence level', () => {
  it('reports verified_pass when mutation and verification happen in different episodes of the same turn', () => {
    const turns = buildTurnProjections(closedLoopEpisodes(), new Map(), []);
    const turn = turns[0]!;
    expect(turn.evidenceLevel).toBe('verified_pass');
    // The mutating episode alone is still "unverified" - the turn verdict is what fixes it.
    expect(turn.mutationCount).toBeGreaterThan(0);
    expect(turn.verifyPassCount).toBeGreaterThan(0);
  });

  it('reports unverified_mutation when nothing was verified or probed', () => {
    const turns = buildTurnProjections(
      [
        episodeFixture({ id: 'ep-0-1', phase: 'mutating', actionCount: 3, mutationCount: 3, endedAt: 10 }),
      ],
      new Map(),
      [],
    );
    expect(turns[0]!.evidenceLevel).toBe('unverified_mutation');
  });

  it('reports runtime_probed when only probes happened', () => {
    const turns = buildTurnProjections(
      [episodeFixture({ id: 'ep-0-1', phase: 'exploring', actionCount: 2, probeCount: 2, endedAt: 10 })],
      new Map(),
      [],
    );
    expect(turns[0]!.evidenceLevel).toBe('runtime_probed');
  });

  it('reports failing_loop when the last verification of the turn never passed', () => {
    const turns = buildTurnProjections(
      [
        episodeFixture({ id: 'ep-0-1', phase: 'mutating', actionCount: 1, mutationCount: 1, endedAt: 10 }),
        episodeFixture({ id: 'ep-0-2', phase: 'verifying', actionCount: 1, verifyFailCount: 1, endedAt: 20 }),
      ],
      new Map(),
      [],
    );
    expect(turns[0]!.evidenceLevel).toBe('failing_loop');
  });

  it('reports failing_loop when an unresolved error_loop alert sits on the turn', () => {
    const episodes = [
      episodeFixture({ id: 'ep-0-1', phase: 'recovering', actionCount: 2, mutationCount: 2, verifyFailCount: 1, endedAt: 20 }),
    ];
    const alert = alertFixture({
      id: 'alert:error_loop:ep-0-1',
      code: 'error_loop',
      severity: 'alert',
      episodeId: 'ep-0-1',
      detectedAt: 20,
    });
    const turns = buildTurnProjections(episodes, new Map(), [alert]);
    expect(turns[0]!.evidenceLevel).toBe('failing_loop');
    expect(turns[0]!.activeAlertCount).toBe(1);
    expect(turns[0]!.dominantPhase).toBe('recovering');
  });

  it('ignores resolved alerts when counting active alerts', () => {
    const episodes = [
      episodeFixture({ id: 'ep-0-1', phase: 'mutating', actionCount: 1, mutationCount: 1, endedAt: 20 }),
    ];
    const resolved = alertFixture({
      id: 'alert:file_churn:ep-0-1',
      code: 'file_churn',
      episodeId: 'ep-0-1',
      resolved: true,
    });
    const turns = buildTurnProjections(episodes, new Map(), [resolved]);
    expect(turns[0]!.activeAlertCount).toBe(0);
    expect(turns[0]!.evidenceLevel).toBe('unverified_mutation');
  });
});

// ---------------------------------------------------------------------------
// contentHash
// ---------------------------------------------------------------------------

describe('turn content hash', () => {
  it('is stable for identical turn shape and 8 hex chars wide', () => {
    const first = buildTurnProjections(closedLoopEpisodes(), new Map(), [])[0]!;
    const second = buildTurnProjections(closedLoopEpisodes(), new Map(), [])[0]!;

    expect(first.contentHash).toMatch(/^[0-9a-f]{8}$/);
    expect(first.contentHash).toBe(second.contentHash);
    expect(
      computeTurnContentHash({
        turnIndex: first.turnIndex,
        isRunning: first.isRunning,
        actionCount: first.actionCount,
        mutationCount: first.mutationCount,
        verifyPassCount: first.verifyPassCount,
        verifyFailCount: first.verifyFailCount,
        probeCount: first.probeCount,
        evidenceLevel: first.evidenceLevel,
        activeAlertCount: first.activeAlertCount,
        touchedFiles: first.touchedFiles,
        episodeIds: first.episodeIds,
      }),
    ).toBe(first.contentHash);
  });

  it('changes when the turn content changes', () => {
    const base = buildTurnProjections(closedLoopEpisodes(), new Map(), [])[0]!;

    const mutated = closedLoopEpisodes();
    const target = mutated[1]!;
    mutated[1] = episodeFixture({ ...target, mutationCount: 99 });
    const changedCount = buildTurnProjections(mutated, new Map(), [])[0]!;

    expect(changedCount.contentHash).not.toBe(base.contentHash);

    const alert = alertFixture({
      id: 'alert:duplicate_read:ep-0-1',
      code: 'duplicate_read',
      episodeId: 'ep-0-1',
      detectedAt: 5,
    });
    const withAlert = buildTurnProjections(closedLoopEpisodes(), new Map(), [alert])[0]!;
    expect(withAlert.contentHash).not.toBe(base.contentHash);

    const verifiedOnlyFail = closedLoopEpisodes().map((episode) =>
      episode.id === 'ep-0-4'
        ? episodeFixture({ ...episode, verifyPassCount: 0, verifyFailCount: 1 })
        : episode,
    );
    const failed = buildTurnProjections(verifiedOnlyFail, new Map(), [])[0]!;
    expect(failed.contentHash).not.toBe(base.contentHash);
  });
});

// ---------------------------------------------------------------------------
// Steering guidance
// ---------------------------------------------------------------------------

describe('buildSteeringGuidance', () => {
  const episodes = closedLoopEpisodes();
  const turns = buildTurnProjections(episodes, new Map([[0, '修复登录报错']]), []);

  it('returns undefined for a healthy session with no unresolved alerts', () => {
    expect(buildSteeringGuidance({ turns, alerts: [], annotations: [] })).toBeUndefined();

    const resolved = alertFixture({
      id: 'alert:file_churn:ep-0-2',
      code: 'file_churn',
      episodeId: 'ep-0-2',
      severity: 'alert',
      resolved: true,
    });
    expect(
      buildSteeringGuidance({ turns, alerts: [resolved], annotations: [] }),
    ).toBeUndefined();
  });

  it('decides observe for watch-only alerts with human wording', () => {
    const watch = alertFixture({
      id: 'alert:unverified_mutation_streak:ep-0-2',
      code: 'unverified_mutation_streak',
      severity: 'watch',
      episodeId: 'ep-0-2',
      metricValue: 6,
      detectedAt: 200,
    });
    const guidance = buildSteeringGuidance({ turns, alerts: [watch], annotations: [] });

    expect(guidance).toBeDefined();
    expect(guidance!.decision).toBe('observe');
    expect(guidance!.headline).toBe('连续修改未验证（已改 6 次）');
    expect(guidance!.detail.length).toBeGreaterThan(0);
    expect(guidance!.recommendedAction).toContain('观察');
    expect(guidance!.steeringPrompt).toBeDefined();
    expect(guidance!.relatedTurnId).toBe('turn-1');
    expect(guidance!.relatedEpisodeId).toBe('ep-0-2');
    expect(guidance!.alertCodes).toEqual(['unverified_mutation_streak']);
  });

  it('decides intervene for red alerts and prefers the highest priority one', () => {
    const watch = alertFixture({
      id: 'alert:duplicate_read:ep-0-1',
      code: 'duplicate_read',
      severity: 'watch',
      episodeId: 'ep-0-1',
      metricValue: 3,
      detectedAt: 900,
    });
    const alert = alertFixture({
      id: 'alert:file_churn:ep-0-2',
      code: 'file_churn',
      severity: 'alert',
      episodeId: 'ep-0-2',
      metricValue: 8,
      detectedAt: 100,
      detail: 'src/a.ts 在成功验证前被连续改写 8 次（其间无通过验证）。',
    });

    const guidance = buildSteeringGuidance({ turns, alerts: [watch, alert], annotations: [] });
    expect(guidance).toBeDefined();
    expect(guidance!.decision).toBe('intervene');
    expect(guidance!.headline).toBe('高频反复改动 a.ts');
    expect(guidance!.relatedEpisodeId).toBe('ep-0-2');
    expect(guidance!.recommendedAction).toContain('立即');
    expect(guidance!.alertCodes).toEqual(['duplicate_read', 'file_churn']);
    expect(guidance!.steeringPrompt).toContain('src/a.ts');
  });

  it('falls back to alert-code copy for every rule without engineering jargon', () => {
    const codes: RuleAlertCode[] = [
      'unverified_mutation_streak',
      'error_loop',
      'file_churn',
      'scope_drift',
      'duplicate_read',
    ];
    for (const code of codes) {
      const alert = alertFixture({
        id: `alert:${code}:ep-0-2`,
        code,
        severity: 'alert',
        episodeId: 'ep-0-2',
        metricValue: 9,
        detectedAt: 300,
      });
      const guidance = buildSteeringGuidance({ turns, alerts: [alert], annotations: [] });
      expect(guidance).toBeDefined();
      const copy = [
        guidance!.headline,
        guidance!.detail,
        guidance!.recommendedAction,
        guidance!.steeringPrompt ?? '',
      ].join('\n');
      expect(copy).not.toMatch(/L1|L2|RuleAlert|Episode|FactEvent|episode/);
      expect(guidance!.headline.length).toBeGreaterThan(0);
      expect(guidance!.steeringPrompt!.length).toBeGreaterThan(10);
    }
  });

  it('prefers an accepted annotation steering prompt for the related turn', () => {
    const alert = alertFixture({
      id: 'alert:error_loop:ep-0-2',
      code: 'error_loop',
      severity: 'alert',
      episodeId: 'ep-0-2',
      metricValue: 3,
      detectedAt: 300,
    });
    const annotations: SemanticAnnotation[] = [
      annotationFixture({
        id: 'a-old',
        targetEpisodeId: 'ep-0-2',
        verificationStatus: 'accepted',
        steeringPrompt: '旧版纠偏指令',
        createdAt: 10,
      }),
      annotationFixture({
        id: 'a-new',
        targetEpisodeId: 'ep-0-1',
        targetTurnId: 'turn-1',
        verificationStatus: 'accepted',
        steeringPrompt: '先别再改了，跑一遍单测把输出贴出来。',
        createdAt: 20,
      }),
      annotationFixture({
        id: 'a-rejected',
        targetEpisodeId: 'ep-0-2',
        verificationStatus: 'rejected_hallucination',
        steeringPrompt: '这条不应该被采用',
        createdAt: 30,
      }),
    ];

    const guidance = buildSteeringGuidance({ turns, alerts: [alert], annotations });
    expect(guidance!.steeringPrompt).toBe('先别再改了，跑一遍单测把输出贴出来。');
  });
});

// ---------------------------------------------------------------------------
// verifyAnnotation: turn-level guardrail (backwards compatible)
// ---------------------------------------------------------------------------

describe('verifyAnnotation turn-level', () => {
  const facts = new FactBuilder()
    .action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' })
    .facts;
  const factsById = factsByIdOf(facts);
  const citedFactIds = [facts[0]!.id];

  function turnOf(episodes: readonly Episode[]): readonly TurnProjection[] {
    return buildTurnProjections(episodes, new Map(), []);
  }

  it('accepts grounded_progress when the loop was closed later in the same turn', () => {
    const episodes = closedLoopEpisodes();
    const turns = turnOf(episodes);
    const annotation = annotationFixture({
      id: 'a1',
      targetEpisodeId: 'ep-0-2',
      targetTurnId: 'turn-1',
      citedFactIds,
    });

    const verified = verifyAnnotation(annotation, factsById, episodes, turns);
    expect(verified.verificationStatus).toBe('accepted');

    // Backwards compatible: without turns the old episode-level verdict still applies.
    const legacy = verifyAnnotation(annotation, factsById, episodes);
    expect(legacy.verificationStatus).toBe('rejected_hallucination');
  });

  it('rejects grounded_progress when the whole turn mutated without any evidence', () => {
    const episodes = [
      episodeFixture({ id: 'ep-0-1', phase: 'exploring', actionCount: 1, inspectedFiles: ['src/a.ts'], endedAt: 10 }),
      episodeFixture({ id: 'ep-0-2', phase: 'mutating', actionCount: 2, mutationCount: 2, endedAt: 20 }),
    ];
    const turns = turnOf(episodes);
    // The targeted episode itself looks clean - only the turn-level view knows the
    // mutation in the sibling episode never got verified.
    const annotation = annotationFixture({
      id: 'a2',
      targetEpisodeId: 'ep-0-1',
      targetTurnId: 'turn-1',
      citedFactIds,
    });

    const verified = verifyAnnotation(annotation, factsById, episodes, turns);
    expect(verified.verificationStatus).toBe('rejected_hallucination');
    expect(verified.rejectionReason).toContain('turn-1');
  });

  it('falls back to episode-level checks when the targeted turn is unknown', () => {
    const episodes = closedLoopEpisodes();
    const annotation = annotationFixture({
      id: 'a3',
      targetEpisodeId: 'ep-0-2',
      targetTurnId: 'turn-99',
      citedFactIds,
    });

    const verified = verifyAnnotation(annotation, factsById, episodes, turnOf(episodes));
    expect(verified.verificationStatus).toBe('rejected_hallucination');
    expect(verified.rejectionReason).toContain('ep-0-2');
  });

  it('passes degraded offline annotations through untouched', () => {
    const annotation = annotationFixture({
      id: 'a4',
      verificationStatus: 'degraded_offline',
      citedFactIds: [],
    });
    expect(verifyAnnotation(annotation, factsById, [], [])).toBe(annotation);
  });
});

// ---------------------------------------------------------------------------
// SessionEngine wiring
// ---------------------------------------------------------------------------

describe('SessionEngine turn projection wiring', () => {
  it('exposes turns and omits steering guidance while healthy', () => {
    const builder = new FactBuilder()
      .prompt('修复登录报错')
      .action({ tool: 'read', category: 'inspect', targetPath: 'src/login.ts' })
      .action({ tool: 'edit', category: 'mutate', targetPath: 'src/login.ts' })
      .action({ tool: 'bash', category: 'verify', command: 'npm test' });

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const projection = engine.getProjection();

    expect(projection.turns).toHaveLength(1);
    const turn = projection.turns[0]!;
    expect(turn.id).toBe('turn-1');
    expect(turn.userPrompt).toBe('修复登录报错');
    expect(turn.mutationCount).toBe(1);
    expect(turn.verifyPassCount).toBe(1);
    expect(turn.evidenceLevel).toBe('verified_pass');
    expect(projection.steeringGuidance).toBeUndefined();
  });

  it('attaches steering guidance once a red alert is live', () => {
    const builder = new FactBuilder().prompt('修一下这个报错');
    for (let index = 0; index < 12; index += 1) {
      builder.action({ tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' });
    }

    const engine = new SessionEngine();
    engine.appendAll(builder.facts);
    const projection = engine.getProjection();

    expect(projection.health).toBe('alert');
    expect(projection.steeringGuidance).toBeDefined();
    expect(projection.steeringGuidance!.decision).toBe('intervene');
    expect(projection.steeringGuidance!.relatedTurnId).toBe('turn-1');
    expect(projection.turns[0]!.evidenceLevel).toBe('unverified_mutation');
  });

  it('drops subagent pre-launch schema/arg rejections without creating phantom failed nodes', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: 1_000, kind: 'user_prompt', text: '并行调研问题' },
      {
        id: 'f2',
        parentId: 'f1',
        ts: 2_000,
        kind: 'action_started',
        callId: 'call-bad-1',
        tool: 'subagent',
        category: 'other',
        subagentName: 'scout',
        subagentTask: '调研 turn-projector 噪声过滤',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: 2_200,
        kind: 'action_finished',
        callId: 'call-bad-1',
        tool: 'subagent',
        category: 'other',
        isError: true,
        outputSummary: 'failed',
        errorSummary: 'No child was launched: args contain unsupported fields',
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: 2_400,
        kind: 'action_started',
        callId: 'call-bad-2',
        tool: 'subagent',
        category: 'other',
        subagentName: 'reviewer',
        subagentTask: '审查关键变更并验证测试',
      },
      {
        id: 'f5',
        parentId: 'f4',
        ts: 2_500,
        kind: 'action_finished',
        callId: 'call-bad-2',
        tool: 'subagent',
        category: 'other',
        isError: true,
        outputSummary: 'invalid parameter: missing required field tasks',
      },
      {
        id: 'f6',
        parentId: 'f5',
        ts: 3_000,
        kind: 'action_started',
        callId: 'call-ok',
        tool: 'subagent',
        category: 'other',
        subagentName: 'scout',
        subagentTask: '调研 turn-projector 噪声过滤',
      },
      {
        id: 'f7',
        parentId: 'f6',
        ts: 5_000,
        kind: 'action_finished',
        callId: 'call-ok',
        tool: 'subagent',
        category: 'other',
        isError: false,
        outputSummary: 'completed',
      },
    ];

    const engine = new SessionEngine();
    engine.appendAll(facts);
    const subagents = engine.getProjection().turns[0]?.subagents ?? [];
    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({
      id: 'call-ok',
      name: 'scout',
      status: 'done',
    });
  });

  it('collapses superseded failed subagent retries while keeping distinct or generic failures', () => {
    const facts: FactEvent[] = [
      { id: 'f1', parentId: null, ts: 1_000, kind: 'user_prompt', text: '重跑子代理任务' },
      // 1) 同任务先失败后重跑成功 -> 失败条应被折叠
      {
        id: 'f2',
        parentId: 'f1',
        ts: 2_000,
        kind: 'action_started',
        callId: 'call-retry-fail',
        tool: 'subagent',
        category: 'other',
        subagentName: 'worker',
        subagentTask: '修复 prompt-cleaner 图片清洗逻辑',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: 3_000,
        kind: 'action_finished',
        callId: 'call-retry-fail',
        tool: 'subagent',
        category: 'other',
        isError: true,
        errorSummary: 'Child exited with code 1',
      },
      {
        id: 'f4',
        parentId: 'f3',
        ts: 3_500,
        kind: 'action_started',
        callId: 'call-retry-ok',
        tool: 'subagent',
        category: 'other',
        subagentName: 'worker',
        subagentTask: '修复  prompt-cleaner  图片清洗逻辑',
      },
      {
        id: 'f5',
        parentId: 'f4',
        ts: 5_000,
        kind: 'action_finished',
        callId: 'call-retry-ok',
        tool: 'subagent',
        category: 'other',
        isError: false,
        outputSummary: 'completed',
      },
      // 2) 不同任务的真实失败 -> 保留告警
      {
        id: 'f6',
        parentId: 'f5',
        ts: 6_000,
        kind: 'action_started',
        callId: 'call-distinct-fail',
        tool: 'subagent',
        category: 'other',
        subagentName: 'tester',
        subagentTask: '运行全量回归测试套件',
      },
      {
        id: 'f7',
        parentId: 'f6',
        ts: 7_000,
        kind: 'action_finished',
        callId: 'call-distinct-fail',
        tool: 'subagent',
        category: 'other',
        isError: true,
        errorSummary: 'vitest failed with 2 errors',
      },
      // 3) 通用占位符（如 subagent）不折叠
      {
        id: 'f8',
        parentId: 'f7',
        ts: 8_000,
        kind: 'action_started',
        callId: 'call-generic-fail',
        tool: 'subagent',
        category: 'other',
        subagentName: 'subagent',
      },
      {
        id: 'f9',
        parentId: 'f8',
        ts: 8_500,
        kind: 'action_finished',
        callId: 'call-generic-fail',
        tool: 'subagent',
        category: 'other',
        isError: true,
        errorSummary: 'worker crashed',
      },
      {
        id: 'f10',
        parentId: 'f9',
        ts: 9_000,
        kind: 'action_started',
        callId: 'call-generic-ok',
        tool: 'subagent',
        category: 'other',
        subagentName: 'subagent',
      },
      {
        id: 'f11',
        parentId: 'f10',
        ts: 9_500,
        kind: 'action_finished',
        callId: 'call-generic-ok',
        tool: 'subagent',
        category: 'other',
        isError: false,
        outputSummary: 'completed',
      },
    ];

    const engine = new SessionEngine();
    engine.appendAll(facts);
    const subagents = engine.getProjection().turns[0]?.subagents ?? [];
    expect(subagents.map((s) => `${s.id}:${s.status}`)).toEqual([
      'call-retry-ok:done',
      'call-distinct-fail:fail',
      'call-generic-fail:fail',
      'call-generic-ok:done',
    ]);
  });
});
