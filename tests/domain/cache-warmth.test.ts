import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CACHE_KEEPALIVE_CONFIG,
  SessionEngine,
  buildCacheKeepaliveAuditSnapshot,
  buildTurnProjections,
  buildWorkspaceSummaries,
  calibrateEmpiricalTtlMs,
  evaluateCacheWarmth,
  evaluateSessionHygiene,
  evaluateStopAttribution,
  extractSessionHygieneTelemetry,
  isSyntheticKeepaliveFact,
  resolveAgentKeepaliveCapability,
  resolveModelCacheProfile,
  type AssistantNoteFact,
  type FactEvent,
  type HostPresenceState,
  type UserPromptFact,
} from '../../src/domain/index.js';
import { foldHygieneBaseline } from '../../src/domain/session-hygiene.js';
import { LifecycleFSM } from '../../src/domain/lifecycle-fsm.js';
import { EpisodeProjector } from '../../src/domain/episode-projector.js';
import { AnomalyEngine } from '../../src/domain/anomaly-engine.js';
import { projectChecklistLedgerFromFacts } from '../../src/domain/checklist-ledger.js';
import { evaluateHygieneCounterfactual } from '../../src/domain/hygiene-session-audit.js';

const AC_HOST: HostPresenceState = {
  isSleeping: false,
  isScreenLocked: false,
  isLowPowerMode: false,
  isOnBattery: false,
};

function makeNote(overrides: Partial<AssistantNoteFact> & { id: string; ts: number }): AssistantNoteFact {
  return {
    parentId: null,
    kind: 'assistant_note',
    text: 'ok',
    hasThinking: false,
    stopReason: 'end_turn',
    outputTokens: 200,
    totalTokens: 150_200,
    uncachedInputTokens: 1_000,
    cacheReadTokens: 149_000,
    model: 'claude-sonnet-4-6',
    ...overrides,
  };
}

function makePrompt(overrides: Partial<UserPromptFact> & { id: string; ts: number }): UserPromptFact {
  return {
    parentId: null,
    kind: 'user_prompt',
    text: 'hello',
    ...overrides,
  };
}

describe('isSyntheticKeepaliveFact', () => {
  it('detects synthetic keepalive user_prompt and assistant_note only', () => {
    expect(isSyntheticKeepaliveFact(makePrompt({ id: 'p1', ts: 1, synthetic: 'cache_keepalive' }))).toBe(true);
    expect(isSyntheticKeepaliveFact(makeNote({ id: 'n1', ts: 2, synthetic: 'cache_keepalive' }))).toBe(true);
    expect(isSyntheticKeepaliveFact(makePrompt({ id: 'p2', ts: 3 }))).toBe(false);
    expect(isSyntheticKeepaliveFact(makeNote({ id: 'n2', ts: 4 }))).toBe(false);
  });
});

describe('resolveAgentKeepaliveCapability', () => {
  it('maps pi to native_silent, antigravity/agy to native_turn, and others to alert_only', () => {
    expect(resolveAgentKeepaliveCapability('pi')).toBe('native_silent');
    expect(resolveAgentKeepaliveCapability('pi-agent')).toBe('native_silent');
    expect(resolveAgentKeepaliveCapability('PI_AGENT')).toBe('native_silent');
    expect(resolveAgentKeepaliveCapability('antigravity')).toBe('native_turn');
    expect(resolveAgentKeepaliveCapability('agy')).toBe('native_turn');
    expect(resolveAgentKeepaliveCapability('claude-code')).toBe('alert_only');
    expect(resolveAgentKeepaliveCapability('codex')).toBe('alert_only');
    expect(resolveAgentKeepaliveCapability(undefined)).toBe('alert_only');
  });
});

describe('resolveModelCacheProfile', () => {
  it('returns empirically grounded TTL and read ratios across model families', () => {
    expect(resolveModelCacheProfile('deepseek-v4-pro')).toMatchObject({
      ttlMs: 3_600_000,
      readRatio: 0.02,
      writeMult: 1.0,
      ttlSource: 'model_profile',
    });
    expect(resolveModelCacheProfile('glm-5.4')).toMatchObject({
      ttlMs: 45 * 60_000,
      readRatio: 0.25,
      writeMult: 1.0,
    });
    expect(resolveModelCacheProfile('glm-5.3-flash')).toMatchObject({
      ttlMs: 9 * 60_000,
      readRatio: 0.287,
      writeMult: 1.0,
      latencyPriorityEligible: true,
    });
    expect(resolveModelCacheProfile('glm-5.3')).toMatchObject({
      ttlMs: 18 * 60_000,
      readRatio: 0.25,
    });
    expect(resolveModelCacheProfile('glm-5.2')).toMatchObject({
      ttlMs: 9 * 60_000,
      readRatio: 0.25,
    });
    expect(resolveModelCacheProfile('gemini-4-neon-high')).toMatchObject({
      ttlMs: 25 * 60_000,
      readRatio: 0.10,
    });
    expect(resolveModelCacheProfile('kimi-k3.1-turbo')).toMatchObject({
      ttlMs: 6 * 60_000,
      readRatio: 0.10,
    });
    expect(resolveModelCacheProfile('kimi-k3')).toMatchObject({
      ttlMs: 5 * 60_000,
      readRatio: 0.10,
    });
    expect(resolveModelCacheProfile('claude-sonnet-4-6')).toMatchObject({
      ttlMs: 5 * 60_000,
      readRatio: 0.10,
      writeMult: 1.25,
    });
    expect(resolveModelCacheProfile('gpt-5.6-terra')).toMatchObject({
      ttlMs: 90_000,
      readRatio: 0.50,
    });
    expect(resolveModelCacheProfile('gpt-5.4')).toMatchObject({
      ttlMs: 9 * 60_000,
      readRatio: 0.50,
    });
    expect(resolveModelCacheProfile('o3-pro')).toMatchObject({
      ttlMs: 9 * 60_000,
      readRatio: 0.50,
    });
    expect(resolveModelCacheProfile('unknown-model')).toMatchObject({
      ttlMs: 300_000,
      readRatio: 0.10,
      writeMult: 1.0,
      ttlSource: 'default',
    });
  });
});

describe('calibrateEmpiricalTtlMs', () => {
  it('upgrades TTL when real adjacent warm gaps exceed profile.ttlMs * 1.15 (capped 60m)', () => {
    const profile = resolveModelCacheProfile('claude-sonnet-4-6'); // 5m
    const base = 1_000_000;
    const facts: FactEvent[] = [
      makeNote({ id: 'n1', ts: base, totalTokens: 100_200, outputTokens: 200, cacheReadTokens: 0 }),
      makeNote({
        id: 'n2',
        ts: base + 12 * 60_000, // 12m gap, > 5m * 1.15
        totalTokens: 105_200,
        outputTokens: 200,
        cacheReadTokens: 90_000, // 90% warm ratio vs prev 100k
      }),
    ];
    expect(calibrateEmpiricalTtlMs(facts, profile)).toEqual({
      ttlMs: 12 * 60_000,
      ttlSource: 'empirical',
    });

    // Synthetic keepalive notes must NOT calibrate empirical TTL
    const withSyntheticOnly: FactEvent[] = [
      makeNote({ id: 'n1', ts: base, totalTokens: 100_200, outputTokens: 200, cacheReadTokens: 0 }),
      makeNote({
        id: 'n2',
        ts: base + 20 * 60_000,
        totalTokens: 100_200,
        outputTokens: 200,
        cacheReadTokens: 95_000,
        synthetic: 'cache_keepalive',
      }),
    ];
    expect(calibrateEmpiricalTtlMs(withSyntheticOnly, profile)).toEqual({
      ttlMs: 5 * 60_000,
      ttlSource: 'model_profile',
    });

    // Cap at 60m
    const cappedFacts: FactEvent[] = [
      makeNote({ id: 'n1', ts: base, totalTokens: 100_200, outputTokens: 200, cacheReadTokens: 0 }),
      makeNote({
        id: 'n2',
        ts: base + 90 * 60_000,
        totalTokens: 100_200,
        outputTokens: 200,
        cacheReadTokens: 95_000,
      }),
    ];
    expect(calibrateEmpiricalTtlMs(cappedFacts, profile)).toEqual({
      ttlMs: 60 * 60_000,
      ttlSource: 'empirical',
    });
  });

  it('ignores cold gaps and gaps across compaction', () => {
    const profile = resolveModelCacheProfile('claude-sonnet-4-6');
    const base = 1_000_000;
    const facts: FactEvent[] = [
      makeNote({ id: 'n1', ts: base, totalTokens: 100_200, outputTokens: 200, cacheReadTokens: 0 }),
      { id: 'c1', parentId: null, ts: base + 5 * 60_000, kind: 'compaction', tokensBefore: 100_000, tokensAfter: 50_000 },
      makeNote({ id: 'n2', ts: base + 20 * 60_000, totalTokens: 100_200, outputTokens: 200, cacheReadTokens: 90_000 }),
    ];
    expect(calibrateEmpiricalTtlMs(facts, profile).ttlSource).toBe('model_profile');
  });
});

describe('evaluateCacheWarmth', () => {
  const baseTs = 10_000_000;

  it('arms Pi native_silent in pre-expiry window and fires strictly within (10s, leadSec]', () => {
    const baseInput = {
      agentType: 'pi',
      model: 'claude-sonnet-4-6', // 5m TTL, readRatio 0.10
      lastWarmTs: baseTs,
      latestContextTokens: 150_000,
      everSawCacheHit: true,
      hostPresence: AC_HOST,
      config: { ...DEFAULT_CACHE_KEEPALIVE_CONFIG, enabled: true, preExpiryLeadSec: 30 },
    };

    // Hot (remaining 4m) -> armed, do not fire yet
    const hot = evaluateCacheWarmth({ ...baseInput, nowMs: baseTs + 60_000 });
    expect(hot.projection.state).toBe('hot');
    expect(hot.projection.keepaliveStatus).toBe('armed');
    expect(hot.shouldFireKeepaliveNow).toBe(false);

    // Cooling outside lead (remaining 50s <= 75s) -> armed, do not fire yet
    const cooling = evaluateCacheWarmth({ ...baseInput, nowMs: baseTs + 250_000 });
    expect(cooling.projection.state).toBe('cooling');
    expect(cooling.projection.keepaliveStatus).toBe('armed');
    expect(cooling.shouldFireKeepaliveNow).toBe(false);

    // Inside lead window (remaining 25s) -> fire now!
    const fire = evaluateCacheWarmth({ ...baseInput, nowMs: baseTs + 275_000 });
    expect(fire.projection.state).toBe('cooling');
    expect(fire.projection.keepaliveStatus).toBe('armed');
    expect(fire.shouldFireKeepaliveNow).toBe(true);

    // Too close to expiry (remaining 8s <= 10s) -> already_cold, NEVER ping
    const tooLate = evaluateCacheWarmth({ ...baseInput, nowMs: baseTs + 292_000 });
    expect(tooLate.projection.guardReason).toBe('already_cold');
    expect(tooLate.projection.keepaliveStatus).toBe('paused_guard');
    expect(tooLate.shouldFireKeepaliveNow).toBe(false);
  });

  it('caps Antigravity native_turn max pings at 2 and degrades cleanly when sidecar is absent', () => {
    const agyOk = evaluateCacheWarmth({
      nowMs: baseTs + 275_000,
      agentType: 'antigravity',
      model: 'claude-sonnet-4-6',
      lastWarmTs: baseTs,
      latestContextTokens: 150_000,
      everSawCacheHit: true,
      sidecarAvailable: true,
      keepalivePingCount: 2,
      config: { enabled: true, maxPingsPerIdleWindow: 5 },
    });
    expect(agyOk.projection.capability).toBe('native_turn');
    expect(agyOk.projection.keepaliveMaxPings).toBe(2);
    expect(agyOk.projection.keepaliveStatus).toBe('exhausted');
    expect(agyOk.projection.guardReason).toBe('max_pings_reached');

    const agyNoSidecar = evaluateCacheWarmth({
      nowMs: baseTs + 275_000,
      agentType: 'antigravity',
      model: 'claude-sonnet-4-6',
      lastWarmTs: baseTs,
      latestContextTokens: 150_000,
      everSawCacheHit: true,
      sidecarAvailable: false,
      config: { enabled: true },
    });
    expect(agyNoSidecar.projection.capability).toBe('alert_only');
    expect(agyNoSidecar.projection.keepaliveStatus).toBe('alert_only');
    expect(agyNoSidecar.projection.keepaliveMaxPings).toBe(2);
    expect(agyNoSidecar.projection.guardReason).toBe('sidecar_unavailable');
    expect(agyNoSidecar.shouldFireKeepaliveNow).toBe(false);
  });

  it('enforces all economic, TTL, host, lifecycle, and concurrency guards', () => {
    const common = {
      nowMs: baseTs + 275_000,
      agentType: 'pi',
      model: 'claude-sonnet-4-6',
      lastWarmTs: baseTs,
      latestContextTokens: 150_000,
      everSawCacheHit: true,
      hostPresence: AC_HOST,
      config: { enabled: true },
    };

    expect(evaluateCacheWarmth({ ...common, config: { enabled: false } }).projection.guardReason).toBe('disabled');
    expect(evaluateCacheWarmth({ ...common, agentType: 'claude-code' }).projection.guardReason).toBe('unsupported_agent');
    expect(evaluateCacheWarmth({ ...common, isSessionPaused: true }).projection.guardReason).toBe('session_paused');
    expect(evaluateCacheWarmth({ ...common, isSubagent: true }).projection.guardReason).toBe('subagent_exempt');
    expect(evaluateCacheWarmth({ ...common, isHeadless: true }).projection.guardReason).toBe('headless_exempt');
    expect(evaluateCacheWarmth({ ...common, everSawCacheHit: false }).projection.guardReason).toBe('no_cache_support');
    expect(evaluateCacheWarmth({ ...common, model: 'gpt-5.6-terra' }).projection.guardReason).toBe('short_ttl_exempt');
    expect(evaluateCacheWarmth({ ...common, model: 'glm-5.4' }).projection.guardReason).toBe('long_ttl_exempt');
    expect(evaluateCacheWarmth({ ...common, latestContextTokens: 80_000 }).projection.guardReason).toBe('small_context');
    expect(evaluateCacheWarmth({ ...common, model: 'gpt-5.4' }).projection.guardReason).toBe('cost_unprofitable');
    expect(evaluateCacheWarmth({ ...common, model: 'glm-5.3-flash', latestContextTokens: 220_000, config: { enabled: true, allowLatencyPriorityModels: false } }).projection.guardReason).toBe('cost_unprofitable');
    expect(evaluateCacheWarmth({ ...common, model: 'glm-5.3-flash', lastWarmTs: baseTs, nowMs: baseTs + 9 * 60_000 - 20_000, latestContextTokens: 220_000, config: { enabled: true, allowLatencyPriorityModels: true } }).shouldFireKeepaliveNow).toBe(true);
    expect(evaluateCacheWarmth({ ...common, hostPresence: { ...AC_HOST, isSleeping: true } }).projection.guardReason).toBe('host_sleeping');
    expect(evaluateCacheWarmth({ ...common, hostPresence: { ...AC_HOST, isScreenLocked: true } }).projection.guardReason).toBe('host_screen_locked');
    expect(evaluateCacheWarmth({ ...common, hostPresence: { ...AC_HOST, isLowPowerMode: true } }).projection.guardReason).toBe('host_low_power');
    expect(evaluateCacheWarmth({ ...common, hostPresence: { ...AC_HOST, isOnBattery: true } }).projection.guardReason).toBe('host_on_battery');
    expect(evaluateCacheWarmth({ ...common, hostPresence: { ...AC_HOST, isOnBattery: true }, config: { enabled: true, pauseOnBattery: false } }).shouldFireKeepaliveNow).toBe(true);
    expect(evaluateCacheWarmth({ ...common, isRunning: true }).projection.guardReason).toBe('session_running');
    expect(evaluateCacheWarmth({ ...common, hasPendingInteraction: true }).projection.guardReason).toBe('pending_interaction');
    expect(evaluateCacheWarmth({ ...common, withinConcurrencyCap: false }).projection.guardReason).toBe('concurrency_cap');
  });
});

describe('session-hygiene integration & synthetic keepalive suppression', () => {
  it('promotes model-scoped everSawCacheHit across foldHygieneBaseline and resets on model change', () => {
    const base = 1_000_000;
    const baseline = foldHygieneBaseline(undefined, [
      makeNote({ id: 'n1', ts: base, model: 'claude-sonnet-4-6', provider: 'anthropic', cacheReadTokens: 120_000 }),
    ]);
    expect(baseline.everSawCacheHit).toBe(true);
    expect(baseline.everSawCacheHitModel).toBe('claude-sonnet-4-6');

    const telemetrySameModel = extractSessionHygieneTelemetry({
      facts: [],
      turns: [],
      alerts: [],
      baseline,
    });
    expect(telemetrySameModel.everSawCacheHit).toBe(true);

    const telemetrySwitched = extractSessionHygieneTelemetry({
      facts: [
        makeNote({
          id: 'n2',
          ts: base + 60_000,
          model: 'unknown-new-model',
          provider: 'other',
          cacheReadTokens: 0,
        }),
      ],
      turns: [],
      alerts: [],
      baseline,
    });
    expect(telemetrySwitched.everSawCacheHit).toBeUndefined();
    expect(telemetrySwitched.provider).toBe('other');
  });

  it('tracks synthetic keepalive ping count, spent tokens, lastCacheActivityTs, and circuit breaker without polluting turns/latency', () => {
    const base = 2_000_000;
    const facts: FactEvent[] = [
      makePrompt({ id: 'p1', ts: base, text: 'real task' }),
      makeNote({ id: 'n1', ts: base + 5_000, model: 'claude-sonnet-4-6', totalTokens: 140_200, outputTokens: 200, cacheReadTokens: 120_000 }),
      makePrompt({ id: 'kp1', ts: base + 270_000, text: '.', synthetic: 'cache_keepalive' }),
      makeNote({ id: 'kn1', ts: base + 272_000, model: 'claude-sonnet-4-6', totalTokens: 140_050, outputTokens: 50, cacheReadTokens: 139_500, synthetic: 'cache_keepalive' }),
    ];

    const telemetry = extractSessionHygieneTelemetry({ facts, turns: [], alerts: [] });
    expect(telemetry.lastCacheActivityTs).toBe(base + 272_000);
    expect(telemetry.keepalivePingCount).toBe(1);
    expect(telemetry.keepaliveTokensSpent).toBe(140_050);
    expect(telemetry.keepaliveCircuitBroken).toBeUndefined();
    expect(telemetry.latencySampleCount).toBe(1);

    // Zero cacheReadTokens trips circuit breaker and does NOT advance lastCacheActivityTs
    const tripped = extractSessionHygieneTelemetry({
      facts: [
        ...facts,
        makeNote({ id: 'kn2', ts: base + 540_000, model: 'claude-sonnet-4-6', totalTokens: 140_050, outputTokens: 50, cacheReadTokens: 0, synthetic: 'cache_keepalive' }),
      ],
      turns: [],
      alerts: [],
    });
    expect(tripped.lastCacheActivityTs).toBe(base + 272_000);
    expect(tripped.keepaliveCircuitBroken).toBe(true);

    // Real user_prompt resets idle-window ping count and circuit breaker
    const reset = extractSessionHygieneTelemetry({
      facts: [
        ...facts,
        makeNote({ id: 'kn2', ts: base + 540_000, model: 'claude-sonnet-4-6', totalTokens: 140_050, outputTokens: 50, cacheReadTokens: 0, synthetic: 'cache_keepalive' }),
        makePrompt({ id: 'p2', ts: base + 600_000, text: 'next real prompt' }),
      ],
      turns: [],
      alerts: [],
    });
    expect(reset.keepalivePingCount).toBeUndefined();
    expect(reset.keepaliveCircuitBroken).toBeUndefined();
  });

  it('prevents IDLE_COLD_MIN_MS false alarms on long-TTL models while keeping 5m/default at 10m', () => {
    const base = 3_000_000;
    const baseTelemetry = {
      compactionCount: 0,
      latestContextTokens: 160_000,
      contextWindowTokens: 200_000,
      contextFillRatio: 0.80,
      sessionAgeHours: 1,
      turnCount: 3,
      latencySampleCount: 0,
      hasMemoryDriftAlert: false,
      lastCacheActivityTs: base,
      everSawCacheHit: true,
    };

    // Default / Claude 5m: alarms at 11m
    const claudeReport = evaluateSessionHygiene({
      sessionId: 's-claude',
      telemetry: { ...baseTelemetry, model: 'claude-sonnet-4-6' },
      nowMs: base + 11 * 60_000,
      coldCacheAlertEnabled: true,
    });
    expect(claudeReport.reasons.some((r) => r.code === 'idle_cache_cold')).toBe(true);

    // glm-5.4 (45m TTL): does NOT alarm at 15m, alarms at 47m
    const glmEarly = evaluateSessionHygiene({
      sessionId: 's-glm',
      telemetry: { ...baseTelemetry, model: 'glm-5.4' },
      nowMs: base + 15 * 60_000,
      coldCacheAlertEnabled: true,
    });
    expect(glmEarly.reasons.some((r) => r.code === 'idle_cache_cold')).toBe(false);

    const glmLate = evaluateSessionHygiene({
      sessionId: 's-glm',
      telemetry: { ...baseTelemetry, model: 'glm-5.4' },
      nowMs: base + 47 * 60_000,
      coldCacheAlertEnabled: true,
    });
    expect(glmLate.reasons.some((r) => r.code === 'idle_cache_cold')).toBe(true);

    // gemini-4-neon (25m TTL): does NOT alarm at 20m
    const geminiEarly = evaluateSessionHygiene({
      sessionId: 's-gemini',
      telemetry: { ...baseTelemetry, model: 'gemini-4-neon-high' },
      nowMs: base + 20 * 60_000,
      coldCacheAlertEnabled: true,
    });
    expect(geminiEarly.reasons.some((r) => r.code === 'idle_cache_cold')).toBe(false);
    expect(geminiEarly.cacheWarmth?.ttlMs).toBe(25 * 60_000);
  });

  it('suppresses synthetic keepalive facts across all domain projectors and SessionEngine', () => {
    const base = 4_000_000;
    const realPrompt = makePrompt({ id: 'p1', ts: base, text: 'implement feature' });
    const realNote = makeNote({
      id: 'n1',
      ts: base + 5_000,
      text: 'done',
      stopReason: 'error',
      errorMessage: 'network EOF',
    });
    const kpPrompt = makePrompt({ id: 'kp1', ts: base + 270_000, text: '.', synthetic: 'cache_keepalive' });
    const kpNote = makeNote({
      id: 'kn1',
      ts: base + 272_000,
      text: 'ok',
      stopReason: 'end_turn',
      synthetic: 'cache_keepalive',
    });
    const facts: FactEvent[] = [realPrompt, realNote, kpPrompt, kpNote];

    // LifecycleFSM
    const fsm = new LifecycleFSM();
    expect(fsm.apply(realPrompt)).toBe('thinking');
    expect(fsm.apply(kpNote)).toBe('thinking');
    expect(fsm.apply(realNote)).toBe('aborted');
    expect(fsm.apply(kpPrompt)).toBe('aborted');

    // EpisodeProjector
    const ep = new EpisodeProjector();
    ep.apply(realPrompt);
    ep.apply({
      id: 'a1',
      parentId: null,
      ts: base + 1_000,
      kind: 'action_started',
      callId: 'c1',
      tool: 'read_file',
      category: 'inspect',
      targetPath: 'a.ts',
    });
    const afterReal = ep.apply(realNote);
    expect(afterReal.closedEpisode?.turnIndex).toBe(0);
    const afterKp = ep.apply(kpPrompt);
    expect(afterKp.closedEpisode).toBeUndefined();
    expect(ep.getCurrentTurnIndex()).toBe(0);

    // Stop attribution ignores trailing synthetic keepalive note
    const stopAttr = evaluateStopAttribution({ facts, isRunning: false });
    expect(stopAttr?.kind).toBe('llm_api_error');

    // Checklist ledger ignores synthetic keepalive prompt
    const checklist = projectChecklistLedgerFromFacts(facts);
    expect(checklist.currentTurnIndex).toBe(1);

    // Turn projection ignores synthetic keepalive prompt
    const closedEpisodes = afterReal.closedEpisode ? [afterReal.closedEpisode] : [];
    const turns = buildTurnProjections(
      closedEpisodes,
      new Map([[0, realPrompt.text]]),
      [],
      'aborted',
      { facts },
    );
    expect(turns.length).toBe(1);

    // Anomaly engine ignores synthetic keepalive prompt boundaries
    const engine = new AnomalyEngine();
    expect(engine.evaluate({ facts, episodes: closedEpisodes, annotations: [] })).toBeDefined();

    // Hygiene session audit ignores synthetic keepalive activity
    const audit = evaluateHygieneCounterfactual(
      {
        traceId: 't1',
        sessionId: 's1',
        ruleId: 'session_hygiene_rollover',
        layer: 'L2',
        action: 'advise',
        severity: 'warning',
        timestamp: base + 10_000,
        evidence: { factIds: [], metrics: {} },
      },
      [kpPrompt, kpNote],
      base + 15 * 60_000,
    );
    expect(audit.status).toBe('inconclusive');

    // SessionEngine + WorkWave cacheKeepaliveContext forwarding
    const se = new SessionEngine();
    se.appendAll([
      { id: 'm1', parentId: null, ts: base, kind: 'session_meta', sessionId: 's-wave', cwd: '/repo', agentType: 'pi' },
      realPrompt,
      { id: 'sa1', parentId: null, ts: base + 1_000, kind: 'action_started', callId: 'c2', tool: 'read_file', category: 'inspect', targetPath: 'a.ts' },
      makeNote({ id: 'n2', ts: base + 4_000, model: 'claude-sonnet-4-6', totalTokens: 150_200, outputTokens: 200, cacheReadTokens: 140_000 }),
      kpPrompt,
      makeNote({ id: 'kn2', ts: base + 275_000, model: 'claude-sonnet-4-6', totalTokens: 150_050, outputTokens: 50, cacheReadTokens: 149_000, synthetic: 'cache_keepalive' }),
    ]);
    const proj = se.getProjection();
    expect(proj.turns.length).toBe(1);
    expect(proj.hygieneTelemetry?.keepalivePingCount).toBe(1);

    const workspaces = buildWorkspaceSummaries(
      [
        {
          sessionId: 's-wave',
          agentType: 'pi',
          cwd: '/repo',
          projectName: 'repo',
          isActive: false,
          lastActivityAt: base + 5_000,
          liveState: 'idle',
          headline: 'implement feature',
          projection: proj,
        },
      ],
      {
        nowMs: base + 275_000 + 275_000,
        cacheKeepaliveContextBySessionId: new Map([
          [
            's-wave',
            {
              agentType: 'pi',
              hostPresence: AC_HOST,
              config: { enabled: true },
            },
          ],
        ]),
      },
    );
    expect(workspaces[0]?.waves[0]?.sessionHygiene?.cacheWarmth?.keepaliveStatus).toBe('armed');
    expect(workspaces[0]?.waves[0]?.sessionHygiene?.cacheWarmth?.state).toBe('cooling');
  });

  it('defaults DEFAULT_CACHE_KEEPALIVE_CONFIG.enabled to true', () => {
    expect(DEFAULT_CACHE_KEEPALIVE_CONFIG.enabled).toBe(true);
  });
});

describe('buildCacheKeepaliveAuditSnapshot', () => {
  it('filters by windowDays, sorts descending, computes summary stats, and slices by limit', () => {
    const nowMs = 1_700_000_000_000;
    const dayMs = 86_400_000;
    const snap = buildCacheKeepaliveAuditSnapshot(
      [
        {
          id: 'old',
          ts: nowMs - 20 * dayMs,
          sessionId: 's-old',
          agentType: 'pi',
          capability: 'native_silent',
          outcome: 'hit',
          cacheReadTokens: 500_000,
          estimatedSavedTokens: 450_000,
        },
        {
          id: 'r-hit',
          ts: nowMs - 1 * dayMs,
          sessionId: 's1',
          agentType: 'pi',
          capability: 'native_silent',
          outcome: 'hit',
          cacheReadTokens: 120_000,
          estimatedSavedTokens: 108_000,
        },
        {
          id: 'r-dispatch',
          ts: nowMs - 2 * dayMs,
          sessionId: 's2',
          agentType: 'antigravity',
          capability: 'native_turn',
          outcome: 'dispatched',
        },
        {
          id: 'r-miss',
          ts: nowMs - 3 * dayMs,
          sessionId: 's3',
          agentType: 'pi',
          capability: 'native_silent',
          outcome: 'miss_cold',
          cacheReadTokens: 0,
        },
        {
          id: 'r-skip-1',
          ts: nowMs - 4 * dayMs,
          sessionId: 's4',
          agentType: 'antigravity',
          capability: 'native_turn',
          outcome: 'skipped',
          guardReason: 'host_on_battery',
        },
        {
          id: 'r-skip-2',
          ts: nowMs - 5 * dayMs,
          sessionId: 's5',
          agentType: 'antigravity',
          capability: 'native_turn',
          outcome: 'skipped',
          guardReason: 'host_on_battery',
        },
        {
          id: 'r-fail',
          ts: nowMs - 6 * dayMs,
          sessionId: 's6',
          agentType: 'antigravity',
          capability: 'native_turn',
          outcome: 'failed',
          errorMessage: '   ' + 'x'.repeat(300) + '   ',
        },
      ],
      { nowMs, windowDays: 14, limit: 3 },
    );

    expect(snap.windowDays).toBe(14);
    expect(snap.generatedAt).toBe(nowMs);
    expect(snap.summary).toEqual({
      windowDays: 14,
      totalRecords: 6,
      warmedCount: 2,
      verifiedHitCount: 1,
      missColdCount: 1,
      skippedCount: 2,
      failedCount: 1,
      totalCacheReadTokens: 120_000,
      estimatedSavedTokens: 108_000,
      lastWarmedAt: nowMs - 1 * dayMs,
      skipReasonCounts: { host_on_battery: 2 },
    });
    expect(snap.records.map((r) => r.id)).toEqual(['r-hit', 'r-dispatch', 'r-miss']);

    const fullSnap = buildCacheKeepaliveAuditSnapshot(
      [
        {
          id: 'r-fail',
          ts: nowMs,
          sessionId: 's6',
          agentType: 'antigravity',
          capability: 'native_turn',
          outcome: 'failed',
          errorMessage: '  err  ' + 'a'.repeat(300),
        },
      ],
      { nowMs },
    );
    expect(fullSnap.records[0]?.errorMessage?.length).toBe(240);
  });
});
