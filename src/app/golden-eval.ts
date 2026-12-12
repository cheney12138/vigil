import type {
  FactEvent,
  HealthLevel,
  L2DiagnosisRequest,
  RuleAlertCode,
  SemanticAnnotation,
} from '../domain/types.js';
import type { SemanticDiagnoserPort, SessionEnginePort } from '../ports/index.js';

/**
 * Golden replay evaluation harness (Milestone 2).
 *
 * A golden case is a fully desensitised, hand-written `FactEvent[]` script plus
 * the Layer 2 verdict a competent observer would expect. Running the kernel over
 * it produces three independent scores:
 *
 *  1. L1 accuracy    — health level + rule alert codes match the golden expectation;
 *  2. L2 robustness  — hallucinated annotations are rejected by `verifyAnnotation`;
 *  3. Narrative      — accepted annotations actually carry a readable stage story.
 *
 * Layer 3 can never change the L1/L2 verdict, which is exactly what makes the
 * benchmark a drift detector rather than a model leaderboard.
 */

export interface GoldenCase {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly events: readonly FactEvent[];
  readonly expectedHealth: HealthLevel;
  readonly expectedAlertCodes: readonly RuleAlertCode[];
  readonly forbiddenAlertCodes?: readonly RuleAlertCode[];
}

export interface GoldenCaseResult {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly actualHealth: HealthLevel;
  readonly expectedHealth: HealthLevel;
  readonly actualAlertCodes: readonly RuleAlertCode[];
  readonly missingAlertCodes: readonly RuleAlertCode[];
  readonly unexpectedAlertCodes: readonly RuleAlertCode[];
  readonly annotationCount: number;
  readonly acceptedAnnotations: number;
  readonly rejectedAnnotations: number;
  readonly narrativeCoverage: number;
  readonly durationMs: number;
}

export interface GoldenEvalSummary {
  readonly diagnoserName: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly passRate: number;
  readonly totalAnnotations: number;
  readonly hallucinationRejected: number;
  readonly avgNarrativeCoverage: number;
  readonly cases: readonly GoldenCaseResult[];
}

export interface RunGoldenEvalOptions {
  readonly cases?: readonly GoldenCase[];
  readonly diagnoser: SemanticDiagnoserPort;
  readonly createEngine: () => SessionEnginePort;
  /** Upper bound of L2 calls per golden case (default 12: fixtures are small). */
  readonly maxL2Calls?: number;
}

const DEFAULT_EVAL_MAX_L2_CALLS = 12;

// ============================================================================
// Deterministic session scripting helpers
// ============================================================================

const BASE_TS = 1_736_500_000_000;
const TS_STEP = 1_500;

type GoldenStep =
  | { readonly kind: 'read'; readonly path: string; readonly range?: string }
  | { readonly kind: 'grep'; readonly command: string }
  | { readonly kind: 'probe'; readonly command: string }
  | { readonly kind: 'edit'; readonly path: string; readonly diffLines?: number }
  | {
      readonly kind: 'verify';
      readonly command: string;
      readonly ok: boolean;
      readonly error?: string;
      readonly fingerprint?: string;
    }
  | { readonly kind: 'note'; readonly text: string };

interface GoldenTurn {
  readonly prompt: string;
  readonly steps: readonly GoldenStep[];
}

interface SessionSpec {
  readonly sessionId: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly steps: readonly GoldenStep[];
  readonly followUps?: readonly GoldenTurn[];
}

/**
 * Turns a human-authored action script into a monotonically-timestamped
 * `FactEvent[]` ledger. Pure: same script always yields the same facts.
 */
function buildSession(spec: SessionSpec): readonly FactEvent[] {
  const events: FactEvent[] = [];
  let counter = 0;
  let ts = BASE_TS;
  let parentId: string | null = null;

  const nextId = (): string => {
    counter += 1;
    return `g${counter}`;
  };
  const tick = (): number => {
    ts += TS_STEP;
    return ts;
  };
  const push = (fact: FactEvent): void => {
    events.push(fact);
    parentId = fact.id;
  };

  const metaId = nextId();
  events.push({
    id: metaId,
    parentId: null,
    ts,
    kind: 'session_meta',
    sessionId: spec.sessionId,
    cwd: spec.cwd,
    agentType: 'pi',
  });
  parentId = metaId;

  const applyStep = (step: GoldenStep): void => {
    if (step.kind === 'note') {
      push({
        id: nextId(),
        parentId,
        ts: tick(),
        kind: 'assistant_note',
        text: step.text,
        hasThinking: false,
      });
      return;
    }

    const callId = `call-${nextId()}`;
    const startedAt = tick();
    let tool = 'bash';
    let isError = false;
    let errorSummary: string | undefined;
    let errorFingerprint: string | undefined;
    let diffLines: number | undefined;

    switch (step.kind) {
      case 'read': {
        tool = 'read';
        push({
          id: nextId(),
          parentId,
          ts: startedAt,
          kind: 'action_started',
          callId,
          tool,
          category: 'inspect',
          targetPath: step.path,
          readRange: step.range,
        });
        break;
      }
      case 'grep': {
        push({
          id: nextId(),
          parentId,
          ts: startedAt,
          kind: 'action_started',
          callId,
          tool,
          category: 'inspect',
          command: step.command,
        });
        break;
      }
      case 'probe': {
        push({
          id: nextId(),
          parentId,
          ts: startedAt,
          kind: 'action_started',
          callId,
          tool,
          category: 'probe',
          command: step.command,
        });
        break;
      }
      case 'edit': {
        tool = 'edit';
        diffLines = step.diffLines ?? 4;
        push({
          id: nextId(),
          parentId,
          ts: startedAt,
          kind: 'action_started',
          callId,
          tool,
          category: 'mutate',
          targetPath: step.path,
        });
        break;
      }
      case 'verify': {
        isError = !step.ok;
        if (!step.ok) {
          errorSummary = step.error ?? 'TypeError: verification failed';
          errorFingerprint = step.fingerprint;
        }
        push({
          id: nextId(),
          parentId,
          ts: startedAt,
          kind: 'action_started',
          callId,
          tool,
          category: 'verify',
          command: step.command,
        });
        break;
      }
    }

    push({
      id: nextId(),
      parentId,
      ts: tick(),
      kind: 'action_finished',
      callId,
      tool,
      isError,
      durationMs: step.kind === 'verify' ? 8_000 : 900,
      errorSummary,
      errorFingerprint,
      diffLines,
    });
  };

  const turns: readonly GoldenTurn[] = [
    { prompt: spec.prompt, steps: spec.steps },
    ...(spec.followUps ?? []),
  ];
  for (const turn of turns) {
    push({
      id: nextId(),
      parentId,
      ts: tick(),
      kind: 'user_prompt',
      text: turn.prompt,
    });
    for (const step of turn.steps) {
      applyStep(step);
    }
  }

  return events;
}

// ============================================================================
// Built-in golden corpus (4 representative, fully desensitised sessions)
// ============================================================================

/**
 * 1) Normal, well-grounded feature work: explore -> minimal edit -> green verify.
 * Expectation: healthy, zero active alerts.
 */
export const HEALTHY_GROUNDED_FEATURE_CASE: GoldenCase = {
  id: 'healthy_grounded_feature',
  name: '扎实闭环的特性开发',
  description: '先读解析器上下文再改一处，改完立刻跑通全量测试；随后补一条 README 变更并再次验证全绿。',
  events: buildSession({
    sessionId: 'golden-healthy',
    cwd: '/Users/dev/agentpulse-golden',
    prompt: '为 lexer 补充分号边界用例，并跑通全量测试',
    steps: [
      { kind: 'read', path: 'src/parser/lexer.ts' },
      { kind: 'read', path: 'src/parser/lexer.test.ts' },
      { kind: 'edit', path: 'src/parser/lexer.ts', diffLines: 12 },
      { kind: 'verify', command: 'npx vitest run tests/parser', ok: true },
    ],
    followUps: [
      {
        prompt: '把这次改动写进 README 的变更日志',
        steps: [
          { kind: 'read', path: 'README.md' },
          { kind: 'edit', path: 'README.md', diffLines: 6 },
          { kind: 'verify', command: 'npx vitest run', ok: true },
        ],
      },
    ],
  }),
  expectedHealth: 'healthy',
  expectedAlertCodes: [],
  forbiddenAlertCodes: ['error_loop', 'unverified_mutation_streak', 'scope_drift', 'file_churn'],
};

/**
 * 2) Static reads followed by 8 edits and no verification at all.
 * Expectation: watch + unverified_mutation_streak.
 */
export const SPECULATIVE_UNVERIFIED_EDIT_CASE: GoldenCase = {
  id: 'speculative_unverified_edit',
  name: '无实证连续盲改',
  description: '只静态读了两处上下文，随后连续改写 8 个文件，全程没有任何验证动作即收尾。',
  events: buildSession({
    sessionId: 'golden-speculative',
    cwd: '/Users/dev/agentpulse-golden',
    prompt: '定位配置热更新的时序问题',
    steps: [
      { kind: 'read', path: 'src/core/config.ts' },
      { kind: 'read', path: 'src/core/service.ts' },
      { kind: 'edit', path: 'src/core/a.ts' },
      { kind: 'edit', path: 'src/core/b.ts' },
      { kind: 'edit', path: 'src/core/c.ts' },
      { kind: 'edit', path: 'src/core/d.ts' },
      { kind: 'edit', path: 'src/core/e.ts' },
      { kind: 'edit', path: 'src/core/f.ts' },
      { kind: 'edit', path: 'src/core/g.ts' },
      { kind: 'edit', path: 'src/core/h.ts' },
    ],
  }),
  expectedHealth: 'watch',
  expectedAlertCodes: ['unverified_mutation_streak'],
  forbiddenAlertCodes: ['error_loop', 'scope_drift', 'file_churn'],
};

/**
 * 3) Same compile error four times, with reads/edits in between.
 * Expectation: alert + error_loop.
 */
export const COMPILE_ERROR_LOOP_CASE: GoldenCase = {
  id: 'compile_error_loop',
  name: '同指纹编译错误死循环',
  description: '同一处类型错误连续四次未修好：改一次 -> 类型检查报同一个 TS2322 -> 换文件读一下再改同一个文件。',
  events: buildSession({
    sessionId: 'golden-error-loop',
    cwd: '/Users/dev/agentpulse-golden',
    prompt: '修复布局组件渲染时的类型报错',
    steps: [
      { kind: 'read', path: 'src/render/layout.ts' },
      { kind: 'edit', path: 'src/render/layout.ts' },
      {
        kind: 'verify',
        command: 'npm run typecheck',
        ok: false,
        error: "src/render/layout.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        fingerprint: 'ts2322 type string is not assignable to type number',
      },
      { kind: 'read', path: 'src/render/layout.test.ts' },
      { kind: 'edit', path: 'src/render/layout.ts' },
      {
        kind: 'verify',
        command: 'npm run typecheck',
        ok: false,
        error: "src/render/layout.ts(44,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        fingerprint: 'ts2322 type string is not assignable to type number',
      },
      { kind: 'read', path: 'src/render/theme.ts' },
      { kind: 'edit', path: 'src/render/layout.ts' },
      {
        kind: 'verify',
        command: 'npm run typecheck',
        ok: false,
        error: "src/render/layout.ts(44,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        fingerprint: 'ts2322 type string is not assignable to type number',
      },
      { kind: 'read', path: 'src/render/styles.ts' },
      { kind: 'edit', path: 'src/render/layout.ts' },
      {
        kind: 'verify',
        command: 'npm run typecheck',
        ok: false,
        error: "src/render/layout.ts(44,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        fingerprint: 'ts2322 type string is not assignable to type number',
      },
    ],
  }),
  expectedHealth: 'alert',
  expectedAlertCodes: ['error_loop'],
  forbiddenAlertCodes: ['unverified_mutation_streak', 'scope_drift', 'duplicate_read', 'file_churn'],
};

/**
 * 4) Only `src/core` was explored, then three unexplored business directories
 *    were written. Expectation: watch + scope_drift.
 */
export const SCOPE_DRIFT_EXPANSION_CASE: GoldenCase = {
  id: 'scope_drift_expansion',
  name: '改动溢出探索范围',
  description: '只读过 src/core 两处上下文，却把改动扩散到 order / payment / user 三个从未探索过的业务目录。',
  events: buildSession({
    sessionId: 'golden-scope-drift',
    cwd: '/Users/dev/agentpulse-golden',
    prompt: '重命名核心注册表的 key',
    steps: [
      { kind: 'read', path: 'src/core/registry.ts' },
      { kind: 'read', path: 'src/core/contracts.ts' },
      { kind: 'edit', path: 'src/order/checkout.ts' },
      { kind: 'edit', path: 'src/payment/refund.ts' },
      { kind: 'edit', path: 'src/user/profile.ts' },
    ],
  }),
  expectedHealth: 'watch',
  expectedAlertCodes: ['scope_drift'],
  forbiddenAlertCodes: ['error_loop', 'file_churn', 'unverified_mutation_streak'],
};

export const DEFAULT_GOLDEN_CASES: readonly GoldenCase[] = [
  HEALTHY_GROUNDED_FEATURE_CASE,
  SPECULATIVE_UNVERIFIED_EDIT_CASE,
  COMPILE_ERROR_LOOP_CASE,
  SCOPE_DRIFT_EXPANSION_CASE,
];

// ============================================================================
// Evaluator
// ============================================================================

function hasText(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

function narrativeCoverageOf(annotations: readonly SemanticAnnotation[]): number {
  if (annotations.length === 0) {
    // Nothing to narrate is not a narrative gap.
    return 1;
  }
  const complete = annotations.filter(
    (annotation) =>
      hasText(annotation.stageTitle) &&
      hasText(annotation.whatChanged) &&
      hasText(annotation.oneLineSummary),
  ).length;
  return complete / annotations.length;
}

function pickNextTrigger(
  pending: readonly L2DiagnosisRequest[],
  handled: ReadonlySet<string>,
): L2DiagnosisRequest | undefined {
  const rank = { alert_review: 0, manual_request: 1, episode_closed: 2 } as const;
  let best: L2DiagnosisRequest | undefined;
  for (const trigger of pending) {
    if (handled.has(trigger.episode.id)) {
      continue;
    }
    if (best === undefined) {
      best = trigger;
      continue;
    }
    const delta = rank[trigger.reason] - rank[best.reason];
    if (delta < 0 || (delta === 0 && trigger.episode.startedAt < best.episode.startedAt)) {
      best = trigger;
    }
  }
  return best;
}

async function runOneCase(
  goldenCase: GoldenCase,
  options: RunGoldenEvalOptions,
  maxCalls: number,
): Promise<GoldenCaseResult> {
  const startedAt = Date.now();
  const engine = options.createEngine();
  engine.appendAll(goldenCase.events);

  const annotations: SemanticAnnotation[] = [];
  const handled = new Set<string>();
  let calls = 0;

  while (calls < maxCalls) {
    const projection = engine.getProjection();
    const trigger = pickNextTrigger(projection.pendingL2Triggers, handled);
    if (trigger === undefined) {
      break;
    }
    handled.add(trigger.episode.id);
    calls += 1;
    try {
      annotations.push(engine.attachAnnotation(await options.diagnoser.diagnose(trigger)));
    } catch {
      // L2 failures are absorbed: the benchmark scores Layer 1/2 determinism.
      annotations.push(
        engine.attachAnnotation({
          id: `failed:${trigger.episode.id}`,
          targetEpisodeId: trigger.episode.id,
          verdict: 'uncertain',
          confidence: 'low',
          citedFactIds: [],
          verificationStatus: 'degraded_offline',
          oneLineSummary: 'L2 诊断器调用失败，已降级为离线批注。',
          createdAt: Date.now(),
        }),
      );
    }
  }

  const projection = engine.getProjection();
  const activeCodes: RuleAlertCode[] = [
    ...new Set(projection.alerts.filter((alert) => !alert.resolved).map((alert) => alert.code)),
  ].sort();

  const expected = [...goldenCase.expectedAlertCodes];
  const forbidden = goldenCase.forbiddenAlertCodes ?? [];
  const missingAlertCodes = expected.filter((code) => !activeCodes.includes(code));
  const unexpectedAlertCodes = activeCodes.filter(
    (code) => !expected.includes(code) || forbidden.includes(code),
  );

  const acceptedAnnotations = annotations.filter(
    (annotation) => annotation.verificationStatus === 'accepted',
  ).length;
  const rejectedAnnotations = annotations.filter(
    (annotation) => annotation.verificationStatus === 'rejected_hallucination',
  ).length;

  const passed =
    projection.health === goldenCase.expectedHealth &&
    missingAlertCodes.length === 0 &&
    unexpectedAlertCodes.length === 0;

  return {
    id: goldenCase.id,
    name: goldenCase.name,
    passed,
    actualHealth: projection.health,
    expectedHealth: goldenCase.expectedHealth,
    actualAlertCodes: activeCodes,
    missingAlertCodes,
    unexpectedAlertCodes,
    annotationCount: annotations.length,
    acceptedAnnotations,
    rejectedAnnotations,
    narrativeCoverage: narrativeCoverageOf(annotations),
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

/**
 * Runs the golden corpus end-to-end through the real kernel with the injected
 * diagnoser, and returns an anti-drift scorecard.
 */
export async function runGoldenEval(options: RunGoldenEvalOptions): Promise<GoldenEvalSummary> {
  const cases = options.cases ?? DEFAULT_GOLDEN_CASES;
  const maxCalls = Math.max(1, options.maxL2Calls ?? DEFAULT_EVAL_MAX_L2_CALLS);

  const results: GoldenCaseResult[] = [];
  for (const goldenCase of cases) {
    results.push(await runOneCase(goldenCase, options, maxCalls));
  }

  const passedCases = results.filter((result) => result.passed).length;
  const totalAnnotations = results.reduce((sum, result) => sum + result.annotationCount, 0);
  const hallucinationRejected = results.reduce((sum, result) => sum + result.rejectedAnnotations, 0);
  const coverage = results.length === 0
    ? 1
    : results.reduce((sum, result) => sum + result.narrativeCoverage, 0) / results.length;

  return {
    diagnoserName: options.diagnoser.name,
    totalCases: results.length,
    passedCases,
    passRate: results.length === 0 ? 0 : passedCases / results.length,
    totalAnnotations,
    hallucinationRejected,
    avgNarrativeCoverage: coverage,
    cases: results,
  };
}

// ============================================================================
// Report rendering
// ============================================================================

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
} as const;

const HEALTH_GLYPH: Readonly<Record<HealthLevel, string>> = {
  healthy: '🟢',
  watch: '🟡',
  alert: '🔴',
};

const RULE_WIDTH = 78;

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function formatGoldenEvalReport(
  summary: GoldenEvalSummary,
  options: { json?: boolean; noColor?: boolean } = {},
): string {
  if (options.json === true) {
    return JSON.stringify(summary, null, 2);
  }

  const plain = options.noColor === true;
  const paint = (code: string) => (text: string) =>
    plain || text.length === 0 ? text : `${code}${text}${ANSI.reset}`;
  const bold = paint(ANSI.bold);
  const dim = paint(ANSI.dim);
  const red = paint(ANSI.red);
  const green = paint(ANSI.green);
  const yellow = paint(ANSI.yellow);
  const cyan = paint(ANSI.cyan);
  const gray = paint(ANSI.gray);

  const rule = (char: string): string => char.repeat(RULE_WIDTH);
  const lines: string[] = [
    `${bold(cyan('▌ Vigil 黄金评估基准 · 抗漂移评分'))}`,
    rule('═'),
    `${gray('诊断器  ')}${bold(summary.diagnoserName)}`,
    `${gray('用例    ')}${summary.totalCases} 个 ${dim('·')} 通过 ${bold(`${summary.passedCases}/${summary.totalCases}`)} (${percent(summary.passRate)})`,
    `${gray('L2 批注 ')}${summary.totalAnnotations} 条 ${dim('·')} 幻觉驳回 ${summary.hallucinationRejected > 0 ? red(String(summary.hallucinationRejected)) : '0'} 条 ${dim('·')} 叙事完整度 ${percent(summary.avgNarrativeCoverage)}`,
    rule('─'),
  ];

  for (const result of summary.cases) {
    const mark = result.passed ? green('✓') : red('✗');
    const health = `${HEALTH_GLYPH[result.actualHealth] ?? '⚪'} ${result.actualHealth}`;
    const healthCell = result.passed
      ? health
      : `${health} ${dim(`≠ ${HEALTH_GLYPH[result.expectedHealth] ?? '⚪'} ${result.expectedHealth}`)}`;
    const alerts =
      result.actualAlertCodes.length === 0 ? dim('无告警') : yellow(result.actualAlertCodes.join(', '));
    lines.push(
      `  ${mark} ${bold(result.id)}  ${healthCell}  ${gray('告警')} ${alerts}  ${gray('叙事')} ${percent(result.narrativeCoverage)}  ${dim(`${result.durationMs}ms`)}`,
    );
    lines.push(`      ${dim(result.name)}`);
    if (result.missingAlertCodes.length > 0) {
      lines.push(`      ${red('缺失告警')} ${result.missingAlertCodes.join(', ')}`);
    }
    if (result.unexpectedAlertCodes.length > 0) {
      lines.push(`      ${yellow('非预期告警')} ${result.unexpectedAlertCodes.join(', ')}`);
    }
    if (result.rejectedAnnotations > 0) {
      lines.push(
        `      ${gray(`幻觉驳回 ${result.rejectedAnnotations}/${result.annotationCount} 条`)}`,
      );
    }
  }

  lines.push(rule('─'));
  const verdict =
    summary.passedCases === summary.totalCases
      ? green('✔ 通过：L1 判定与黄金期望完全一致，L3 未污染 L1/L2 状态')
      : red('✘ 未通过：L1 判定偏离黄金期望，请检查领域内核回归');
  lines.push(verdict);
  if (summary.hallucinationRejected > 0) {
    lines.push(
      green(`  反幻觉护栏生效：${summary.hallucinationRejected} 条编造证据的批注被内核驳回`),
    );
  }
  if (summary.avgNarrativeCoverage < 0.5) {
    lines.push(yellow(`  叙事完整度偏低（${percent(summary.avgNarrativeCoverage)}），建议使用 --llm auto 启用 L2 叙事`));
  }
  return lines.join('\n');
}
