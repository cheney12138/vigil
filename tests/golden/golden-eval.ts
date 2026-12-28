import {
  buildWorkspaceSummaries,
  evaluateTopologyShadowTraces,
  type WorkWaveSessionInput,
} from '../../src/domain/index.js';
import type {
  HealthLevel,
  ImmuneCounterfactualStatus,
  ImmuneRuleId,
  ProcessProbeResult,
  SessionHygieneLevel,
  StopAttributionKind,
  SubagentReconciliationVerdict,
  WorkWaveMode,
} from '../../src/domain/types.js';

export type GoldenCategory =
  | 'stop_attribution'
  | 'wave_clustering'
  | 'telemetry_hygiene'
  | 'stalled_probe'
  | 'error_loop'
  | 'immune_shadow'
  | 'multi_agent_topology';

export interface GoldenExpectation {
  readonly waveCount?: number;
  readonly waveMode?: WorkWaveMode;
  readonly health?: HealthLevel;
  /** `null` strictly requires `stopAttribution` to be absent (`undefined`). */
  readonly stopAttributionKind?: StopAttributionKind | null;
  readonly stopAttributionSeverity?: 'red' | 'amber';
  readonly completedBeforeStop?: boolean;
  readonly retryable?: boolean;
  readonly irreversibleCommandIncludes?: string;
  readonly hygieneLevel?: SessionHygieneLevel;
  readonly contextFillRatioMax?: number;
  readonly contextFillRatioMin?: number;
  readonly titleNotContains?: readonly string[];
  readonly titleContains?: readonly string[];
  readonly probeVerdict?: ProcessProbeResult['verdict'];
  readonly hasErrorLoop?: boolean;
  /** `null` strictly requires no shadow immune trigger (`undefined`). */
  readonly shadowRuleId?: ImmuneRuleId | null;
  readonly counterfactualStatus?: ImmuneCounterfactualStatus;
  readonly expectedBottleneckNodeId?: string;
  readonly expectedBottleneckRemediationNonEmpty?: boolean;
  readonly expectedDiscrepancyCount?: number;
  readonly expectedNodeVerdicts?: Readonly<Record<string, SubagentReconciliationVerdict>>;
  readonly expectedTopologyShadowRuleIds?: readonly string[];
  readonly forbiddenTopologyShadowRuleIds?: readonly string[];
}

export interface GoldenObservedResult {
  readonly waveCount?: number;
  readonly waveMode?: WorkWaveMode;
  readonly health?: HealthLevel;
  readonly stopAttributionKind?: StopAttributionKind | null;
  readonly stopAttributionSeverity?: 'red' | 'amber';
  readonly completedBeforeStop?: boolean;
  readonly retryable?: boolean;
  readonly irreversibleCommand?: string;
  readonly hygieneLevel?: SessionHygieneLevel;
  readonly contextFillRatio?: number;
  readonly title?: string;
  readonly probeVerdict?: ProcessProbeResult['verdict'];
  readonly hasErrorLoop?: boolean;
  readonly shadowRuleId?: ImmuneRuleId | null;
  readonly counterfactualStatus?: ImmuneCounterfactualStatus;
  readonly bottleneckNodeId?: string;
  readonly bottleneckRemediationPrompt?: string;
  readonly discrepancyCount?: number;
  readonly nodeVerdicts?: Readonly<Record<string, SubagentReconciliationVerdict>>;
  readonly topologyShadowRuleIds?: readonly string[];
}

export interface GoldenCase {
  readonly id: string;
  readonly title: string;
  readonly category: GoldenCategory;
  readonly run?: () => GoldenObservedResult;
  readonly topologySessions?: readonly WorkWaveSessionInput[];
  readonly topologyNowMs?: number;
  readonly expect: GoldenExpectation;
}

export interface GoldenCaseResult {
  readonly id: string;
  readonly title: string;
  readonly category: GoldenCategory;
  readonly passed: boolean;
  readonly falsePositive: boolean;
  readonly falseNegative: boolean;
  readonly failures: readonly string[];
  readonly observed: GoldenObservedResult;
}

export interface GoldenSuiteReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly results: readonly GoldenCaseResult[];
}

function isAlertHygiene(level: SessionHygieneLevel | undefined): boolean {
  return level === 'watch' || level === 'rollover_recommended';
}

function runTopologyGoldenCase(testCase: GoldenCase): GoldenObservedResult {
  const sessions = testCase.topologySessions ?? [];
  const workspaces = buildWorkspaceSummaries(
    sessions,
    testCase.topologyNowMs !== undefined ? { nowMs: testCase.topologyNowMs } : undefined,
  );
  const allWaves = workspaces.flatMap((ws) => ws.waves);
  const wave = allWaves.find((item) => item.topology !== undefined) ?? allWaves[0];
  const topology = wave?.topology;
  if (wave === undefined || topology === undefined) {
    return {
      waveCount: allWaves.length,
      ...(wave === undefined ? {} : { waveMode: wave.mode, health: wave.health }),
    };
  }

  const traces = evaluateTopologyShadowTraces(topology, {
    waveId: wave.id,
    sessionId: wave.primarySessionId,
    agent: wave.orchestratorAgentType ?? wave.agentTypes[0] ?? 'unknown',
    timestamp: testCase.topologyNowMs ?? wave.startedAt,
  });

  const nodeVerdicts: Record<string, SubagentReconciliationVerdict> = {};
  for (const node of topology.nodes) {
    nodeVerdicts[node.id] = node.reconciliation.verdict;
  }

  const bottleneckNode =
    topology.summary.bottleneckNodeId !== undefined
      ? topology.nodes.find((node) => node.id === topology.summary.bottleneckNodeId)
      : undefined;

  return {
    waveCount: allWaves.length,
    waveMode: wave.mode,
    health: wave.health,
    ...(topology.summary.bottleneckNodeId === undefined
      ? {}
      : { bottleneckNodeId: topology.summary.bottleneckNodeId }),
    ...(bottleneckNode?.remediationPrompt === undefined
      ? {}
      : { bottleneckRemediationPrompt: bottleneckNode.remediationPrompt }),
    discrepancyCount: topology.summary.discrepancyNodes,
    nodeVerdicts,
    topologyShadowRuleIds: traces.map((trace) => trace.ruleId),
  };
}

function evaluateCase(testCase: GoldenCase): GoldenCaseResult {
  const observed =
    testCase.run !== undefined
      ? testCase.run()
      : testCase.topologySessions !== undefined
        ? runTopologyGoldenCase(testCase)
        : {};
  const expected = testCase.expect;
  const failures: string[] = [];
  let falsePositive = false;
  let falseNegative = false;

  if (expected.waveCount !== undefined && observed.waveCount !== expected.waveCount) {
    failures.push(`waveCount: expected ${expected.waveCount}, got ${String(observed.waveCount)}`);
  }

  if (expected.waveMode !== undefined && observed.waveMode !== expected.waveMode) {
    failures.push(`waveMode: expected ${expected.waveMode}, got ${String(observed.waveMode)}`);
    if (expected.waveMode === 'single_turn' && observed.waveMode === 'parallel_wave') {
      falsePositive = true;
    }
  }

  if (expected.health !== undefined && observed.health !== expected.health) {
    failures.push(`health: expected ${expected.health}, got ${String(observed.health)}`);
    if (
      expected.health === 'healthy' &&
      (observed.health === 'watch' || observed.health === 'alert')
    ) {
      falsePositive = true;
    } else if (
      (expected.health === 'watch' || expected.health === 'alert') &&
      observed.health === 'healthy'
    ) {
      falseNegative = true;
    }
  }

  if (expected.stopAttributionKind !== undefined) {
    const observedKind = observed.stopAttributionKind ?? null;
    if (expected.stopAttributionKind === null) {
      if (observedKind !== null) {
        failures.push(`stopAttributionKind: expected null/undefined, got ${observedKind}`);
        falsePositive = true;
      }
    } else if (observedKind !== expected.stopAttributionKind) {
      failures.push(
        `stopAttributionKind: expected ${expected.stopAttributionKind}, got ${String(observedKind)}`,
      );
      if (observedKind === null) {
        falseNegative = true;
      }
    }
  }

  if (
    expected.stopAttributionSeverity !== undefined &&
    observed.stopAttributionSeverity !== expected.stopAttributionSeverity
  ) {
    failures.push(
      `stopAttributionSeverity: expected ${expected.stopAttributionSeverity}, got ${String(observed.stopAttributionSeverity)}`,
    );
    if (expected.stopAttributionSeverity === 'amber' && observed.stopAttributionSeverity === 'red') {
      falsePositive = true;
    } else if (
      expected.stopAttributionSeverity === 'red' &&
      observed.stopAttributionSeverity === undefined
    ) {
      falseNegative = true;
    }
  }

  if (
    expected.completedBeforeStop !== undefined &&
    observed.completedBeforeStop !== expected.completedBeforeStop
  ) {
    failures.push(
      `completedBeforeStop: expected ${String(expected.completedBeforeStop)}, got ${String(observed.completedBeforeStop)}`,
    );
    if (expected.completedBeforeStop && !observed.completedBeforeStop) {
      falseNegative = true;
    } else if (!expected.completedBeforeStop && observed.completedBeforeStop) {
      falsePositive = true;
    }
  }

  if (expected.retryable !== undefined && observed.retryable !== expected.retryable) {
    failures.push(
      `retryable: expected ${String(expected.retryable)}, got ${String(observed.retryable)}`,
    );
    if (!expected.retryable && observed.retryable) {
      falsePositive = true;
    }
  }

  if (expected.irreversibleCommandIncludes !== undefined) {
    const cmd = observed.irreversibleCommand ?? '';
    if (!cmd.includes(expected.irreversibleCommandIncludes)) {
      failures.push(
        `irreversibleCommand: expected to include ${JSON.stringify(expected.irreversibleCommandIncludes)}, got ${JSON.stringify(cmd)}`,
      );
      falseNegative = true;
    }
  }

  if (expected.hygieneLevel !== undefined && observed.hygieneLevel !== expected.hygieneLevel) {
    failures.push(
      `hygieneLevel: expected ${expected.hygieneLevel}, got ${String(observed.hygieneLevel)}`,
    );
    if (expected.hygieneLevel === 'healthy' && isAlertHygiene(observed.hygieneLevel)) {
      falsePositive = true;
    } else if (
      expected.hygieneLevel === 'watch' &&
      observed.hygieneLevel === 'rollover_recommended'
    ) {
      falsePositive = true;
    } else if (isAlertHygiene(expected.hygieneLevel) && observed.hygieneLevel === 'healthy') {
      falseNegative = true;
    } else if (
      expected.hygieneLevel === 'rollover_recommended' &&
      observed.hygieneLevel !== 'rollover_recommended'
    ) {
      falseNegative = true;
    }
  }

  if (expected.contextFillRatioMin !== undefined) {
    if (
      observed.contextFillRatio === undefined ||
      observed.contextFillRatio < expected.contextFillRatioMin
    ) {
      failures.push(
        `contextFillRatio: expected >= ${expected.contextFillRatioMin}, got ${String(observed.contextFillRatio)}`,
      );
    }
  }

  if (expected.contextFillRatioMax !== undefined) {
    if (
      observed.contextFillRatio === undefined ||
      observed.contextFillRatio > expected.contextFillRatioMax
    ) {
      failures.push(
        `contextFillRatio: expected <= ${expected.contextFillRatioMax}, got ${String(observed.contextFillRatio)}`,
      );
      if (
        observed.contextFillRatio !== undefined &&
        observed.contextFillRatio > expected.contextFillRatioMax
      ) {
        falsePositive = true;
      }
    }
  }

  if (expected.titleContains !== undefined) {
    const title = observed.title ?? '';
    for (const needle of expected.titleContains) {
      if (!title.includes(needle)) {
        failures.push(`title: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(title)}`);
      }
    }
  }

  if (expected.titleNotContains !== undefined) {
    const title = observed.title ?? '';
    for (const forbidden of expected.titleNotContains) {
      if (title.includes(forbidden)) {
        failures.push(
          `title: expected NOT to contain ${JSON.stringify(forbidden)}, got ${JSON.stringify(title)}`,
        );
        falsePositive = true;
      }
    }
  }

  if (expected.probeVerdict !== undefined && observed.probeVerdict !== expected.probeVerdict) {
    failures.push(
      `probeVerdict: expected ${expected.probeVerdict}, got ${String(observed.probeVerdict)}`,
    );
    if (
      (expected.probeVerdict === 'active_build_tree' ||
        expected.probeVerdict === 'multi_core_active' ||
        expected.probeVerdict === 'not_found' ||
        expected.probeVerdict === 'running') &&
      (observed.probeVerdict === 'waiting_io_or_input' ||
        observed.probeVerdict === 'single_core_high_cpu' ||
        observed.probeVerdict === 'cpu_spin_runaway')
    ) {
      falsePositive = true;
    } else if (
      (expected.probeVerdict === 'waiting_io_or_input' ||
        expected.probeVerdict === 'single_core_high_cpu' ||
        expected.probeVerdict === 'cpu_spin_runaway') &&
      (observed.probeVerdict === 'not_found' ||
        observed.probeVerdict === 'running' ||
        observed.probeVerdict === 'multi_core_active' ||
        observed.probeVerdict === 'active_build_tree')
    ) {
      falseNegative = true;
    }
  }

  if (expected.hasErrorLoop !== undefined && observed.hasErrorLoop !== expected.hasErrorLoop) {
    failures.push(
      `hasErrorLoop: expected ${String(expected.hasErrorLoop)}, got ${String(observed.hasErrorLoop)}`,
    );
    if (!expected.hasErrorLoop && observed.hasErrorLoop) {
      falsePositive = true;
    } else if (expected.hasErrorLoop && !observed.hasErrorLoop) {
      falseNegative = true;
    }
  }

  if (expected.shadowRuleId !== undefined) {
    const observedRule = observed.shadowRuleId ?? null;
    if (expected.shadowRuleId === null) {
      if (observedRule !== null) {
        failures.push(`shadowRuleId: expected null/undefined, got ${observedRule}`);
        falsePositive = true;
      }
    } else if (observedRule !== expected.shadowRuleId) {
      failures.push(`shadowRuleId: expected ${expected.shadowRuleId}, got ${String(observedRule)}`);
      if (observedRule === null) {
        falseNegative = true;
      }
    }
  }

  if (
    expected.counterfactualStatus !== undefined &&
    observed.counterfactualStatus !== expected.counterfactualStatus
  ) {
    failures.push(
      `counterfactualStatus: expected ${expected.counterfactualStatus}, got ${String(observed.counterfactualStatus)}`,
    );
  }

  if (expected.expectedBottleneckNodeId !== undefined) {
    if (observed.bottleneckNodeId !== expected.expectedBottleneckNodeId) {
      failures.push(
        `bottleneckNodeId: expected ${expected.expectedBottleneckNodeId}, got ${String(observed.bottleneckNodeId)}`,
      );
      if (observed.bottleneckNodeId === undefined) {
        falseNegative = true;
      }
    }
  }

  if (
    expected.expectedBottleneckRemediationNonEmpty === true &&
    (observed.bottleneckRemediationPrompt ?? '').trim().length === 0
  ) {
    failures.push('bottleneckRemediationPrompt: expected non-empty remediationPrompt');
    falseNegative = true;
  }

  if (expected.expectedDiscrepancyCount !== undefined) {
    if (observed.discrepancyCount !== expected.expectedDiscrepancyCount) {
      failures.push(
        `discrepancyCount: expected ${expected.expectedDiscrepancyCount}, got ${String(observed.discrepancyCount)}`,
      );
      if (expected.expectedDiscrepancyCount === 0 && (observed.discrepancyCount ?? 0) > 0) {
        falsePositive = true;
      } else if (expected.expectedDiscrepancyCount > 0 && (observed.discrepancyCount ?? 0) === 0) {
        falseNegative = true;
      }
    }
  }

  if (expected.expectedNodeVerdicts !== undefined) {
    for (const [nodeId, expectedVerdict] of Object.entries(expected.expectedNodeVerdicts)) {
      const actualVerdict = observed.nodeVerdicts?.[nodeId];
      if (actualVerdict !== expectedVerdict) {
        failures.push(
          `nodeVerdicts[${nodeId}]: expected ${expectedVerdict}, got ${String(actualVerdict)}`,
        );
        const expectedHealthy =
          expectedVerdict === 'read_only' || expectedVerdict === 'verified_pass';
        const actualFlagged =
          actualVerdict === 'unverified_claim' || actualVerdict === 'failing_claim';
        if (expectedHealthy && actualFlagged) {
          falsePositive = true;
        } else if (!expectedHealthy && (actualVerdict === 'read_only' || actualVerdict === 'verified_pass' || actualVerdict === undefined)) {
          falseNegative = true;
        }
      }
    }
  }

  if (expected.expectedTopologyShadowRuleIds !== undefined) {
    const actualRuleIds = new Set(observed.topologyShadowRuleIds ?? []);
    for (const ruleId of expected.expectedTopologyShadowRuleIds) {
      if (!actualRuleIds.has(ruleId)) {
        failures.push(
          `topologyShadowRuleIds: expected to include ${ruleId}, got ${JSON.stringify(observed.topologyShadowRuleIds ?? [])}`,
        );
        falseNegative = true;
      }
    }
  }

  if (expected.forbiddenTopologyShadowRuleIds !== undefined) {
    const actualRuleIds = new Set(observed.topologyShadowRuleIds ?? []);
    for (const forbiddenRuleId of expected.forbiddenTopologyShadowRuleIds) {
      if (actualRuleIds.has(forbiddenRuleId)) {
        failures.push(
          `topologyShadowRuleIds: expected NOT to include ${forbiddenRuleId}, got ${JSON.stringify(observed.topologyShadowRuleIds ?? [])}`,
        );
        falsePositive = true;
      }
    }
  }

  return {
    id: testCase.id,
    title: testCase.title,
    category: testCase.category,
    passed: failures.length === 0,
    falsePositive,
    falseNegative,
    failures,
    observed,
  };
}

export function evaluateGoldenSuite(cases: readonly GoldenCase[]): GoldenSuiteReport {
  const results = cases.map(evaluateCase);
  let passed = 0;
  let falsePositives = 0;
  let falseNegatives = 0;

  for (const result of results) {
    if (result.passed) {
      passed += 1;
    }
    if (result.falsePositive) {
      falsePositives += 1;
    }
    if (result.falseNegative) {
      falseNegatives += 1;
    }
  }

  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    falsePositives,
    falseNegatives,
    results,
  };
}

/**
 * Pure deterministic diagnostic text scrubber for capturing future fixtures
 * safely without leaking usernames, bearer tokens, API keys, or long secrets.
 */
export function redactDiagnosticText(raw: string): string {
  return raw
    .replace(/\/Users\/(?!<redacted>)[^/\s"':;)]+(\/|$)/g, '/Users/<redacted>$1')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer <redacted>')
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{10,}\b/g, 'sk-<redacted>')
    .replace(/\bghp_[A-Za-z0-9]{10,}\b/g, 'ghp_<redacted>')
    .replace(/\b(?:gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, '<redacted-token>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '<redacted-token>')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, 'AIza<redacted>')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?\b/g, '<redacted-jwt>')
    .replace(/\b[0-9a-f]{32,}\b/gi, '<redacted-hex>')
    .replace(/\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}\b/g, '<redacted-token>');
}
