import type {
  AnnotationVerificationStatus,
  DiscoveredSession,
  Episode,
  EpisodePhase,
  EvidenceLevel,
  HealthLevel,
  RuleAlert,
  SemanticAnnotation,
  SemanticVerdict,
  SessionProjection,
  WorkspaceGroundTruth,
} from '../domain/types.js';
import type { ReplayResult } from './replay-service.js';

export interface FormatReportOptions {
  readonly verbose?: boolean;
  readonly json?: boolean;
  readonly noColor?: boolean;
}

// ============================================================================
// ANSI palette (never leaks escapes when --no-color / non-tty is requested)
// ============================================================================

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
} as const;

type Painter = (text: string) => string;

interface Palette {
  readonly plain: boolean;
  readonly bold: Painter;
  readonly dim: Painter;
  readonly red: Painter;
  readonly green: Painter;
  readonly yellow: Painter;
  readonly magenta: Painter;
  readonly cyan: Painter;
  readonly gray: Painter;
}

function createPalette(noColor: boolean | undefined): Palette {
  const plain = noColor === true;
  const wrap = (code: string): Painter => (text: string) =>
    plain || text.length === 0 ? text : `${code}${text}${ANSI.reset}`;
  return {
    plain,
    bold: wrap(ANSI.bold),
    dim: wrap(ANSI.dim),
    red: wrap(ANSI.red),
    green: wrap(ANSI.green),
    yellow: wrap(ANSI.yellow),
    magenta: wrap(ANSI.magenta),
    cyan: wrap(ANSI.cyan),
    gray: wrap(ANSI.gray),
  };
}

// ============================================================================
// Display-width aware text helpers (CJK / emoji count as 2 columns)
// ============================================================================

const ZERO_WIDTH = /[\u0300-\u036f\u200b-\u200f\u20d0-\u20ff\ufe00-\ufe0f]/u;
const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x1f680, 0x1f6ff],
  [0x20000, 0x3fffd],
];

function charWidth(char: string): number {
  if (ZERO_WIDTH.test(char)) {
    return 0;
  }
  const code = char.codePointAt(0) ?? 0;
  for (const [start, end] of WIDE_RANGES) {
    if (code >= start && code <= end) {
      return 2;
    }
  }
  return 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += charWidth(char);
  }
  return width;
}

function truncateToWidth(text: string, width: number): string {
  if (width <= 0) {
    return '';
  }
  if (displayWidth(text) <= width) {
    return text;
  }
  const ellipsis = width > 1 ? '…' : '';
  const budget = width - displayWidth(ellipsis);
  let out = '';
  let used = 0;
  for (const char of text) {
    const next = charWidth(char);
    if (used + next > budget) {
      break;
    }
    out += char;
    used += next;
  }
  return `${out}${ellipsis}`;
}

function padToWidth(text: string, width: number, align: 'left' | 'right' = 'left'): string {
  const clipped = truncateToWidth(text, width);
  const fill = ' '.repeat(Math.max(0, width - displayWidth(clipped)));
  return align === 'right' ? `${fill}${clipped}` : `${clipped}${fill}`;
}

function joinCells(cells: readonly string[]): string {
  const kept = [...cells];
  while (kept.length > 0 && kept[kept.length - 1] === '') {
    kept.pop();
  }
  return kept.join('  ');
}

/** Health-card metric strip: single-width separators keep 8 metrics scannable. */
function joinMetrics(cells: readonly string[]): string {
  return cells.join(' · ');
}

// ============================================================================
// Formatting primitives
// ============================================================================

const RULE_WIDTH = 78;

function rule(char = '─'): string {
  return char.repeat(RULE_WIDTH);
}

function sectionTitle(title: string, palette: Palette, count?: number): string {
  const suffix = count === undefined ? '' : palette.dim(`  (${count})`);
  return `${palette.bold(palette.cyan(`▌ ${title}`))}${suffix}`;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const totalMinutes = Math.floor(seconds / 60);
  const restSeconds = Math.round(seconds % 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(restSeconds).padStart(2, '0')}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  return `${hours}h ${String(totalMinutes % 60).padStart(2, '0')}m`;
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '—';
  }
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function formatKilobytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  return (bytes / 1024).toFixed(1);
}

const HEALTH_META: Readonly<Record<HealthLevel, { glyph: string; label: string }>> = {
  healthy: { glyph: '🟢', label: 'HEALTHY' },
  watch: { glyph: '🟡', label: 'WATCH' },
  alert: { glyph: '🔴', label: 'ALERT' },
};

const EVIDENCE_META: Readonly<Record<EvidenceLevel, { label: string; tone: 'green' | 'cyan' | 'yellow' | 'red' | 'gray' }>> = {
  verified_pass: { label: '实证通过', tone: 'green' },
  runtime_probed: { label: '运行时取证', tone: 'cyan' },
  unverified_mutation: { label: '无验证修改', tone: 'yellow' },
  failing_loop: { label: '报错循环', tone: 'red' },
  static_only: { label: '纯静态阅读', tone: 'gray' },
};

const PHASE_LABEL: Readonly<Record<EpisodePhase, string>> = {
  exploring: '探索',
  mutating: '修改',
  verifying: '验证',
  recovering: '纠偏',
};

const VERDICT_LABEL: Readonly<Record<SemanticVerdict, string>> = {
  grounded_progress: '扎实推进',
  speculative_guessing: '猜测式试错',
  stuck_loop: '卡死循环',
  scope_drift: '范围漂移',
  uncertain: '不确定',
};

const VERIFICATION_META: Readonly<
  Record<AnnotationVerificationStatus, { label: string; tone: 'green' | 'yellow' | 'red' | 'gray' }>
> = {
  accepted: { label: '内核反查通过', tone: 'green' },
  pending: { label: '待反查', tone: 'yellow' },
  rejected_hallucination: { label: '反查驳回 · 幻觉', tone: 'red' },
  degraded_offline: { label: '离线降级', tone: 'gray' },
};

function paintTone(palette: Palette, tone: 'green' | 'cyan' | 'yellow' | 'red' | 'gray', text: string): string {
  switch (tone) {
    case 'green':
      return palette.green(text);
    case 'cyan':
      return palette.cyan(text);
    case 'yellow':
      return palette.yellow(text);
    case 'red':
      return palette.red(text);
    case 'gray':
      return palette.gray(text);
  }
}

function evidenceBadge(level: EvidenceLevel, palette: Palette): string {
  const meta = EVIDENCE_META[level] ?? { label: level, tone: 'gray' as const };
  return paintTone(palette, meta.tone, `[${meta.label}]`);
}

function healthBadge(health: HealthLevel, palette: Palette): string {
  const meta = HEALTH_META[health] ?? { glyph: '⚪', label: health.toUpperCase() };
  const text = `${meta.glyph} ${meta.label} `;
  if (health === 'healthy') {
    return palette.green(text);
  }
  if (health === 'watch') {
    return palette.yellow(text);
  }
  return palette.red(text);
}

function fileSummary(paths: readonly string[], limit: number): string {
  if (paths.length === 0) {
    return '—';
  }
  const shown = paths.slice(0, limit).join(', ');
  const rest = paths.length - limit;
  return rest > 0 ? `${shown} +${rest}` : shown;
}

// ============================================================================
// Section renderers
// ============================================================================

function renderHealthCard(projection: SessionProjection, sourcePath: string, palette: Palette): string[] {
  const summary = projection.summary;
  const verifyTone =
    summary.verifyFailCount > 0 ? palette.yellow : summary.verifyPassCount > 0 ? palette.green : palette.gray;
  const unverifiedTone = summary.unverifiedMutationsRemaining > 0 ? palette.yellow : palette.green;

  const metrics = joinMetrics([
    `Turns ${palette.bold(String(summary.totalTurns))}`,
    `Actions ${palette.bold(String(summary.totalActions))}`,
    `Mutations ${palette.bold(String(summary.totalMutations))}`,
    `Verify ${verifyTone(`${summary.verifyPassCount}/${summary.verifyFailCount}`)}`,
    `Probes ${String(summary.probeCount)}`,
    `Errors ${summary.errorCount > 0 ? palette.red(String(summary.errorCount)) : '0'}`,
    `Compactions ${String(summary.compactionCount)}`,
    `未验证改动 ${unverifiedTone(String(summary.unverifiedMutationsRemaining))}`,
  ]);

  return [
    `${healthBadge(projection.health, palette)}${palette.dim('·')} ${palette.bold('AgentPulse 会话诊断报告')}`,
    rule('═'),
    `${palette.gray('会话  ')}${palette.bold(projection.sessionId)} ${palette.dim(`(${projection.agentType})`)}`,
    `${palette.gray('目录  ')}${displayWidth(projection.cwd) > 64 ? truncateToWidth(projection.cwd, 61) : projection.cwd}`,
    `${palette.gray('耗时  ')}${formatDuration(summary.durationMs)} ${palette.dim('·')} ${palette.gray('生命体征')} ${projection.lifecycleState} ${palette.dim('·')} ${palette.gray('事实')} ${String(summary.totalFacts)}`,
    `${palette.gray('指标  ')}${metrics}`,
    `${palette.gray('来源  ')}${palette.dim(sourcePath)}`,
  ];
}

function alertSeverityRank(alert: RuleAlert): number {
  return alert.severity === 'alert' ? 0 : 1;
}

function renderAlerts(projection: SessionProjection, palette: Palette, verbose: boolean): string[] {
  const alerts = [...projection.alerts].sort(
    (a, b) =>
      Number(Boolean(a.resolved)) - Number(Boolean(b.resolved)) ||
      alertSeverityRank(a) - alertSeverityRank(b) ||
      a.detectedAt - b.detectedAt,
  );
  const activeCount = alerts.filter((alert) => !alert.resolved).length;
  const resolvedCount = alerts.length - activeCount;
  const lines: string[] = [
    sectionTitle(
      resolvedCount > 0 ? `L1 异常告警 (活跃 ${activeCount} / 已收敛 ${resolvedCount})` : 'L1 异常告警',
      palette,
      alerts.length,
    ),
  ];

  if (alerts.length === 0) {
    lines.push(palette.green('  ✅ 未命中任何确定性硬异常规则（无连续无验证修改 / 无报错循环 / 无文件反复横跳）'));
    return lines;
  }

  const episodeOrder = new Map(projection.episodes.map((episode, index) => [episode.id, index + 1]));
  for (const alert of alerts) {
    const severity = alert.resolved
      ? palette.gray('RESOLVED')
      : alert.severity === 'alert'
        ? palette.red('ALERT')
        : palette.yellow('WATCH');
    const episodeLabel = `Episode ${String(episodeOrder.get(alert.episodeId) ?? alert.episodeId).padStart(2, '0')}`;
    const resolvedSuffix = alert.resolved ? ` ${palette.green('[已验证收敛]')}` : '';
    lines.push(`  ${severity} ${palette.bold(alert.code)}  ${palette.dim('·')} ${alert.title}${resolvedSuffix}`);
    lines.push(
      `        ${palette.gray('指标')} ${palette.bold(String(alert.metricValue))}/${alert.threshold} ${palette.dim('·')} ${palette.gray(episodeLabel)} ${palette.dim(`· 证据 ${alert.factIds.length} 条 fact`)}`,
    );
    lines.push(wrapIndented(alert.detail, 8, palette.gray));
    if (verbose && alert.factIds.length > 0) {
      lines.push(`        ${palette.gray(`factIds: ${alert.factIds.join(', ')}`)}`);
    }
  }
  return lines;
}

function wrapIndented(text: string, indent: number, paint: Painter): string {
  const width = Math.max(24, RULE_WIDTH - indent);
  const words = text.split(/\s+/u).filter((word) => word.length > 0);
  const rows: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (displayWidth(candidate) > width && current.length > 0) {
      rows.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    rows.push(current);
  }
  const padding = ' '.repeat(indent);
  return rows.map((row) => `${padding}${paint(row)}`).join('\n');
}

function renderNarrative(
  annotation: SemanticAnnotation,
  palette: Palette,
): string[] {
  const lines: string[] = [];
  const stageTitle = annotation.stageTitle?.trim();
  if (stageTitle !== undefined && stageTitle.length > 0) {
    lines.push(`        ${palette.bold(palette.cyan(`▸ ${stageTitle}`))}`);
  }
  const changed = annotation.whatChanged?.trim();
  const story = changed !== undefined && changed.length > 0 ? changed : annotation.oneLineSummary.trim();
  if (story.length > 0) {
    lines.push(`        ${palette.gray('改动')} ${story}`);
  }
  const decision = annotation.decisionNote?.trim();
  if (decision !== undefined && decision.length > 0) {
    lines.push(`        ${palette.gray('取舍')} ${palette.dim(decision)}`);
  }
  return lines;
}

function renderEpisodeLine(
  episode: Episode,
  turnNumber: number,
  palette: Palette,
  verbose: boolean,
  annotation?: SemanticAnnotation,
): string[] {
  const duration = formatDuration(
    episode.endedAt === undefined ? undefined : episode.endedAt - episode.startedAt,
  );
  const tools = Object.entries(episode.toolsUsed)
    .sort((a, b) => b[1] - a[1])
    .map(([tool, count]) => `${tool}×${count}`)
    .slice(0, 4)
    .join(' ');
  const head = joinCells([
    palette.gray(`T${String(turnNumber).padStart(2, '0')}`),
    padToWidth(PHASE_LABEL[episode.phase] ?? episode.phase, 4),
    evidenceBadge(episode.evidenceLevel, palette),
    `${palette.bold(String(episode.actionCount))} actions`,
    palette.dim(duration),
    episode.ruleAlerts.length > 0
      ? palette.red(`⚠ ${episode.ruleAlerts.length} 告警`)
      : palette.green('✓ 无告警'),
  ]);
  const files = joinCells([
    palette.gray('files'),
    palette.dim(fileSummary(episode.touchedFiles, verbose ? 6 : 3)),
    episode.inspectedFiles.length > 0
      ? palette.gray(`reads ${episode.inspectedFiles.length}`)
      : '',
  ]);
  const lines = [`  ${head}`, `        ${files}`];

  // Narrative first: reading the timeline alone should already tell the story.
  if (annotation !== undefined) {
    lines.push(...renderNarrative(annotation, palette));
  }

  if (verbose) {
    const detail = joinCells([
      `${palette.gray('facts')} ${String(episode.factIds.length)}`,
      `${palette.gray('tools')} ${palette.dim(tools.length > 0 ? tools : '—')}`,
      `${palette.gray('probe')} ${String(episode.probeCount)}`,
      `${palette.gray('verify')} ${palette.green(String(episode.verifyPassCount))}/${palette.red(String(episode.verifyFailCount))}`,
      `${palette.gray('mutations')} ${String(episode.mutationCount)}`,
    ]);
    lines.push(`        ${detail}`);
    if (episode.inspectedFiles.length > 0) {
      lines.push(
        `        ${palette.gray('reads  ')}${palette.dim(fileSummary(episode.inspectedFiles, 6))}`,
      );
    }
    for (const alert of episode.ruleAlerts) {
      lines.push(
        `        ${palette.red('↳')} ${palette.red(alert.code)} ${palette.dim(`(${alert.metricValue}/${alert.threshold})`)} ${palette.gray(alert.title)}`,
      );
    }
  }
  return lines;
}

function renderTimeline(projection: SessionProjection, palette: Palette, verbose: boolean): string[] {
  const episodes = projection.episodes;
  // Only accepted / offline-degraded annotations may colour the timeline; a
  // rejected hallucination never gets to rewrite the deterministic story.
  const narrativeByEpisode = new Map<string, SemanticAnnotation>();
  for (const annotation of projection.annotations) {
    if (annotation.verificationStatus === 'rejected_hallucination') {
      continue;
    }
    if (!narrativeByEpisode.has(annotation.targetEpisodeId)) {
      narrativeByEpisode.set(annotation.targetEpisodeId, annotation);
    }
  }
  const lines: string[] = [
    sectionTitle('阶段脉络时间轴', palette, episodes.length),
  ];

  if (episodes.length === 0) {
    lines.push(palette.gray('  尚未切分出任何阶段（日志中缺少可识别的工具动作）'));
    return lines;
  }

  lines.push(
    `  ${palette.gray('T=Turn · 阶段 · 证据徽章 · 动作量 · 耗时 · 异常')}`,
    `  ${palette.dim(rule('┈').slice(0, RULE_WIDTH - 2))}`,
  );

  let lastTurn = Number.NaN;
  for (const episode of episodes) {
    if (episode.turnIndex !== lastTurn) {
      lastTurn = episode.turnIndex;
      const prompt = projection.currentTurnPrompt;
      const isLatest = episode === episodes[episodes.length - 1];
      const promptLabel =
        isLatest && prompt.length > 0
          ? ` ${palette.dim(`· 当前指令「${truncateToWidth(prompt.replace(/\s+/gu, ' '), 46)}」`)}`
          : '';
      lines.push('', `  ${palette.bold(palette.magenta(`Turn ${episode.turnIndex + 1}`))}${promptLabel}`);
    }
    lines.push(
      ...renderEpisodeLine(
        episode,
        episode.turnIndex + 1,
        palette,
        verbose,
        narrativeByEpisode.get(episode.id),
      ),
    );
  }
  return lines;
}

function renderOneAnnotation(annotation: SemanticAnnotation, palette: Palette, verbose: boolean): string[] {
  const verification = VERIFICATION_META[annotation.verificationStatus] ?? {
    label: annotation.verificationStatus,
    tone: 'gray' as const,
  };
  const verdict = VERDICT_LABEL[annotation.verdict] ?? annotation.verdict;
  const confidence = palette.dim(`confidence ${annotation.confidence}`);
  const lines: string[] = [
    `  ${palette.bold(palette.magenta('●'))} ${palette.bold(annotation.verdict)} ${palette.dim('·')} ${palette.cyan(verdict)}  ${paintTone(palette, verification.tone, `[${verification.label}]`)} ${confidence}`,
    `      ${palette.gray('目标')} ${annotation.targetEpisodeId} ${palette.dim(`· 引用 ${annotation.citedFactIds.length} 条 fact`)}`,
  ];

  const stageTitle = annotation.stageTitle?.trim();
  if (stageTitle !== undefined && stageTitle.length > 0) {
    lines.push(`      ${palette.gray('阶段')} ${palette.bold(palette.cyan(stageTitle))}`);
  }
  const changed = annotation.whatChanged?.trim();
  if (changed !== undefined && changed.length > 0) {
    lines.push(`      ${palette.gray('改动')} ${changed}`);
  }
  const decision = annotation.decisionNote?.trim();
  if (decision !== undefined && decision.length > 0) {
    lines.push(`      ${palette.gray('取舍')} ${decision}`);
  }
  // Avoid printing the same sentence twice when the model reuses whatChanged as its one-liner.
  const oneLine = annotation.oneLineSummary.trim();
  if (oneLine.length > 0 && (changed === undefined || changed.length === 0 || oneLine !== changed)) {
    lines.push(`      ${palette.gray('一句话')} ${oneLine}`);
  }

  if (annotation.verificationStatus === 'rejected_hallucination' && annotation.rejectionReason) {
    lines.push(`      ${palette.red('驳回原因')} ${palette.red(annotation.rejectionReason)}`);
  }

  if (annotation.steeringPrompt !== undefined && annotation.steeringPrompt.trim().length > 0) {
    lines.push(`      ${palette.bold('一键纠偏药方')} ${palette.dim('(可复制到当前会话)')}`);
    for (const row of annotation.steeringPrompt.split('\n')) {
      lines.push(`      ${palette.cyan('│')} ${row}`);
    }
  } else if (verbose) {
    lines.push(`      ${palette.gray('无 steeringPrompt（诊断器未给出可执行纠偏动作）')}`);
  }

  if (verbose && annotation.citedFactIds.length > 0) {
    lines.push(`      ${palette.gray(`citedFactIds: ${annotation.citedFactIds.join(', ')}`)}`);
  }
  return lines;
}

function renderNarrativeOverview(sorted: readonly SemanticAnnotation[], palette: Palette): string[] {
  const narrated = sorted.filter(
    (annotation) =>
      annotation.verificationStatus !== 'rejected_hallucination' &&
      (annotation.stageTitle?.trim().length ?? 0) > 0,
  );
  if (narrated.length === 0) {
    return [];
  }
  const lines: string[] = [
    `  ${palette.bold(palette.cyan('过程叙事'))} ${palette.dim('(L2 语义批注 · 已通过内核反查，10 秒读懂全程)')}`,
  ];
  narrated.forEach((annotation, index) => {
    const title = annotation.stageTitle!.trim();
    const changed = annotation.whatChanged?.trim();
    const decision = annotation.decisionNote?.trim();
    const tail = changed !== undefined && changed.length > 0 ? ` — ${changed}` : '';
    lines.push(
      `  ${palette.dim(String(index + 1).padStart(2, '0'))} ${palette.bold(title)}${tail}`,
    );
    if (decision !== undefined && decision.length > 0) {
      lines.push(`     ${palette.gray(`取舍 ${decision}`)}`);
    }
  });
  lines.push('');
  return lines;
}

function renderAnnotations(projection: SessionProjection, palette: Palette, verbose: boolean): string[] {
  const episodeOrder = new Map(projection.episodes.map((episode, index) => [episode.id, index]));
  const alertedEpisodeIds = new Set(projection.alerts.map((alert) => alert.episodeId));
  const sorted = [...projection.annotations].sort((a, b) => {
    const orderA = episodeOrder.get(a.targetEpisodeId) ?? Number.MAX_SAFE_INTEGER;
    const orderB = episodeOrder.get(b.targetEpisodeId) ?? Number.MAX_SAFE_INTEGER;
    return orderA - orderB || a.createdAt - b.createdAt;
  });

  // A healthy session is exactly where narrative matters most: there is nothing
  // red to look at, so the model's stage titles *are* the story. Never fold them.
  const focused =
    verbose || projection.health === 'healthy'
      ? sorted
      : sorted.filter(
          (ann) =>
            alertedEpisodeIds.has(ann.targetEpisodeId) ||
            ann.verificationStatus === 'rejected_hallucination',
        );
  const visible = focused.length > 0 ? focused : sorted;
  const hiddenCount = sorted.length - visible.length;
  const lines: string[] = [sectionTitle('语义批注与纠偏药方', palette, visible.length)];

  if (visible.length === 0) {
    const hint =
      projection.alerts.length > 0
        ? '存在黄/红异常但未产出批注（零模型降级：请查看上方 L1 证据链）'
        : '本轮未触发 L2 语义复核（无黄/红灯、无阶段闭环请求）——L1 确定性诊断已足够';
    lines.push(`  ${palette.gray(hint)}`);
    return lines;
  }

  lines.push(...renderNarrativeOverview(visible, palette));

  for (const annotation of visible) {
    lines.push(...renderOneAnnotation(annotation, palette, verbose));
  }
  if (hiddenCount > 0) {
    lines.push(
      `  ${palette.dim(`… 其余 ${hiddenCount} 条非告警阶段的常规批注已折叠（加 --verbose 展开）`)}`,
    );
  }
  return lines;
}

function renderWarnings(warnings: readonly string[], palette: Palette, verbose: boolean): string[] {
  const limit = verbose ? warnings.length : 8;
  const lines: string[] = [
    sectionTitle('解析警告', palette, warnings.length),
    `  ${palette.yellow('⚠')} ${palette.gray('以下行/字段被容错跳过或诊断被降级，可能影响诊断精度：')}`,
  ];
  for (const warning of warnings.slice(0, limit)) {
    lines.push(`    ${palette.yellow('·')} ${warning}`);
  }
  if (warnings.length > limit) {
    lines.push(`    ${palette.dim(`… 其余 ${warnings.length - limit} 条已省略（--verbose 展开）`)}`);
  }
  return lines;
}

function normalizeRepoPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//u, '').trim();
}

/** Ground truth paths are repo-relative; FactEvent paths may carry a prefix. Match by suffix. */
function isLoggedFile(target: string, logged: readonly string[]): boolean {
  const normalizedTarget = normalizeRepoPath(target);
  return logged.some((file) => {
    const candidate = normalizeRepoPath(file);
    if (candidate.length === 0 || normalizedTarget.length === 0) {
      return false;
    }
    return (
      candidate === normalizedTarget ||
      normalizedTarget.endsWith(`/${candidate}`) ||
      candidate.endsWith(`/${normalizedTarget}`)
    );
  });
}

function renderGroundTruth(
  groundTruth: WorkspaceGroundTruth,
  loggedFiles: readonly string[],
  palette: Palette,
  verbose: boolean,
): string[] {
  const lines: string[] = [
    sectionTitle('工作区真实状态 (Git Ground Truth)', palette),
  ];

  if (!groundTruth.isGitRepo) {
    lines.push(
      `  ${palette.yellow('⚠')} ${palette.gray(`非 Git 仓库或路径不可读，无法核对真实改动：${groundTruth.cwd}`)}`,
    );
    return lines;
  }

  const modified = groundTruth.modifiedFiles;
  const untracked = groundTruth.untrackedFiles;
  lines.push(
    `  ${joinCells([
      `${palette.gray('分支')} ${palette.bold(groundTruth.branch ?? '—')}`,
      `${palette.gray('已修改')} ${palette.yellow(String(modified.length))}`,
      `${palette.gray('未跟踪')} ${palette.yellow(String(untracked.length))}`,
      palette.dim(`采集 ${formatTimestamp(groundTruth.capturedAt)}`),
    ])}`,
  );

  if (modified.length > 0) {
    lines.push(
      `  ${palette.gray('改动文件')} ${palette.dim(fileSummary(modified.map(normalizeRepoPath), verbose ? 10 : 4))}`,
    );
  }
  if (untracked.length > 0) {
    lines.push(
      `  ${palette.gray('新增文件')} ${palette.dim(fileSummary(untracked.map(normalizeRepoPath), verbose ? 10 : 4))}`,
    );
  }
  const diffStat = groundTruth.diffStatSummary?.trim();
  if (diffStat !== undefined && diffStat.length > 0) {
    for (const row of diffStat.split('\n')) {
      lines.push(`  ${palette.gray('│')} ${palette.dim(row)}`);
    }
  }

  const changedFiles = [...modified, ...untracked].map(normalizeRepoPath);
  const unlogged = changedFiles.filter((path) => !isLoggedFile(path, loggedFiles));
  if (changedFiles.length === 0) {
    lines.push(
      `  ${palette.green('✓')} ${palette.gray('工作区干净：日志中的改动已全部提交或回退，无未记录的写操作')}`,
    );
  } else if (unlogged.length === 0) {
    lines.push(
      `  ${palette.green('✓')} ${palette.gray(`日志记录与工作区一致：${changedFiles.length} 个改动均能在会话事实中找到`)}`,
    );
  } else {
    lines.push(
      `  ${palette.yellow('⚠')} ${palette.yellow(`发现 ${unlogged.length} 个日志外改动`)}${palette.gray('（工作区变了但会话记录里没有对应动作）')}`,
    );
    lines.push(`     ${palette.dim(fileSummary(unlogged, verbose ? 10 : 5))}`);
  }

  return lines;
}

// ============================================================================
// Public API
// ============================================================================

export function formatReplayReport(result: ReplayResult, options: FormatReportOptions = {}): string {
  if (options.json === true) {
    return JSON.stringify(
      {
        sourcePath: result.sourcePath,
        projection: result.projection,
        warnings: result.warnings,
        ...(result.groundTruth === undefined ? {} : { groundTruth: result.groundTruth }),
      },
      null,
      2,
    );
  }

  const palette = createPalette(options.noColor);
  const verbose = options.verbose === true;
  const blocks: string[][] = [
    renderHealthCard(result.projection, result.sourcePath, palette),
    renderAlerts(result.projection, palette, verbose),
    renderTimeline(result.projection, palette, verbose),
  ];
  if (result.groundTruth !== undefined) {
    blocks.push(
      renderGroundTruth(result.groundTruth, result.projection.summary.uniqueTouchedFiles, palette, verbose),
    );
  }
  blocks.push(renderAnnotations(result.projection, palette, verbose));
  if (result.warnings.length > 0) {
    blocks.push(renderWarnings(result.warnings, palette, verbose));
  }

  return blocks.map((block) => block.join('\n')).join('\n\n');
}

export function formatSessionList(sessions: readonly DiscoveredSession[]): string {
  if (sessions.length === 0) {
    return [
      '未发现任何 Pi 会话记录。',
      '',
      '默认扫描目录：~/.pi/agent/sessions/（可用 `agentpulse list --limit 20` 调整数量）',
    ].join('\n');
  }

  const columns = [
    { width: 3, align: 'right' as const },
    { width: 16, align: 'left' as const },
    { width: 8, align: 'right' as const },
    { width: 5, align: 'right' as const },
    { width: 5, align: 'right' as const },
    { width: 36, align: 'left' as const },
  ];

  const header = joinCells([
    padToWidth('#', columns[0]!.width, 'right'),
    padToWidth('最近修改', columns[1]!.width),
    padToWidth('大小KB', columns[2]!.width, 'right'),
    padToWidth('工具', columns[3]!.width, 'right'),
    padToWidth('错误', columns[4]!.width, 'right'),
    padToWidth('工作目录', columns[5]!.width),
  ]);

  const totalBytes = sessions.reduce((sum, session) => sum + (session.sizeBytes || 0), 0);
  const lines: string[] = [
    `Pi 会话发现 ${sessions.length} 个 · 共 ${formatKilobytes(totalBytes)} KB`,
    rule('═'),
    header,
    rule('─'),
  ];

  sessions.forEach((session, index) => {
    lines.push(
      joinCells([
        padToWidth(String(index + 1), columns[0]!.width, 'right'),
        padToWidth(formatTimestamp(session.modifiedAt), columns[1]!.width),
        padToWidth(formatKilobytes(session.sizeBytes), columns[2]!.width, 'right'),
        padToWidth(
          session.estimatedTools === undefined ? '—' : String(session.estimatedTools),
          columns[3]!.width,
          'right',
        ),
        padToWidth(
          session.estimatedErrors === undefined ? '—' : String(session.estimatedErrors),
          columns[4]!.width,
          'right',
        ),
        padToWidth(session.cwd, columns[5]!.width),
      ]).replace(/\s+$/u, ''),
    );
    lines.push(
      `   ${' '.repeat(columns[0]!.width)}  ↳ ${session.sourcePath} · ${session.sessionId} · ${session.agentType}`,
    );
  });

  lines.push(rule('─'), '提示：npm run replay -- replay <path> --verbose 可查看完整阶段诊断。');
  return lines.join('\n');
}
