import type { Episode, EpisodePhase, HealthLevel, RuleAlert, SemanticAnnotation } from '../domain/types.js';
import type { LiveSessionSnapshot } from '../ports/index.js';
import { LIVE_STATE_LABELS, PHASE_TITLES } from './live-daemon.js';

/**
 * Terminal renderer for `agentpulse watch`.
 *
 * Pure string building: no I/O, no clocks beyond the injected `now`, no colors
 * when `--no-color`. The frame is designed to be repainted in place every few
 * hundred milliseconds, so every line is independently meaningful and never
 * wider than the frame rule (CJK/emoji aware truncation).
 */

export interface RenderLiveWatchOptions {
  readonly socketPath?: string;
  readonly connected?: boolean;
  readonly noColor?: boolean;
  readonly now?: number;
}

const FRAME_WIDTH = 80;
const RULE_WIDTH = 76;
const STORY_EPISODE_LIMIT = 3;

// ============================================================================
// Palette (identical ANSI codes to the replay report, never leaks when --no-color)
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
// Display-width aware helpers (CJK / emoji count as 2 columns)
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

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function rule(char = '─'): string {
  return char.repeat(RULE_WIDTH);
}

// ============================================================================
// Small formatters
// ============================================================================

function formatClock(now: number): string {
  if (!Number.isFinite(now) || now <= 0) {
    return '--:--:--';
  }
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function formatAgo(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1_000) {
    return '刚刚';
  }
  return `${formatElapsed(ms)} 前`;
}

const HEALTH_GLYPH: Readonly<Record<HealthLevel, string>> = {
  healthy: '🟢',
  watch: '🟡',
  alert: '🔴',
};

const HEALTH_LABEL: Readonly<Record<HealthLevel, string>> = {
  healthy: '健康',
  watch: '关注',
  alert: '严重',
};

const PHASE_LABEL: Readonly<Record<EpisodePhase, string>> = {
  exploring: PHASE_TITLES.exploring,
  mutating: PHASE_TITLES.mutating,
  verifying: PHASE_TITLES.verifying,
  recovering: PHASE_TITLES.recovering,
};

const EVIDENCE_LABEL: Readonly<Record<Episode['evidenceLevel'], string>> = {
  verified_pass: '实证通过',
  runtime_probed: '运行时取证',
  unverified_mutation: '无验证修改',
  failing_loop: '报错循环',
  static_only: '纯静态阅读',
};

function stateLabel(snapshot: LiveSessionSnapshot): string {
  const label = LIVE_STATE_LABELS[snapshot.liveState] ?? snapshot.liveState;
  if (!snapshot.isActive && snapshot.liveState === 'idle') {
    return '已结束';
  }
  return label;
}

function healthGlyph(snapshot: LiveSessionSnapshot): string {
  if (snapshot.liveState === 'stalled') {
    return '🔴';
  }
  return HEALTH_GLYPH[snapshot.projection.health] ?? '⚪';
}

function evidenceBadge(episode: Episode, palette: Palette): string {
  const label = EVIDENCE_LABEL[episode.evidenceLevel] ?? episode.evidenceLevel;
  const text = `[${label}]`;
  switch (episode.evidenceLevel) {
    case 'verified_pass':
      return palette.green(text);
    case 'runtime_probed':
      return palette.cyan(text);
    case 'unverified_mutation':
      return palette.yellow(text);
    case 'failing_loop':
      return palette.red(text);
    default:
      return palette.gray(text);
  }
}

/** Only verdict-bearing annotations may colour the storyline; rejections never do. */
function usableAnnotations(snapshot: LiveSessionSnapshot): Map<string, SemanticAnnotation> {
  const byEpisode = new Map<string, SemanticAnnotation>();
  for (const annotation of snapshot.projection.annotations) {
    if (annotation.verificationStatus === 'rejected_hallucination') {
      continue;
    }
    const existing = byEpisode.get(annotation.targetEpisodeId);
    if (existing === undefined || annotation.createdAt >= existing.createdAt) {
      byEpisode.set(annotation.targetEpisodeId, annotation);
    }
  }
  return byEpisode;
}

function activeAlerts(snapshot: LiveSessionSnapshot): RuleAlert[] {
  return [...snapshot.projection.alerts]
    .filter((alert) => alert.resolved !== true)
    .sort((left, right) => {
      const severity = Number(right.severity === 'alert') - Number(left.severity === 'alert');
      return severity !== 0 ? severity : right.detectedAt - left.detectedAt;
    });
}

// ============================================================================
// Sections
// ============================================================================

function renderHeader(
  sessions: readonly LiveSessionSnapshot[],
  options: RenderLiveWatchOptions,
  palette: Palette,
  now: number,
): string[] {
  const connected = options.connected !== false;
  const connLabel = connected ? '🟢 已连接 daemon' : '🔴 未连接 daemon';
  const connBadge = connected ? palette.green(connLabel) : palette.red(connLabel);
  const activeCount = sessions.filter((session) => session.isActive).length;
  const titleText = '🫀 AgentPulse Live Watch';
  const title = palette.bold(palette.cyan(titleText));
  const gap = Math.max(1, FRAME_WIDTH - 2 - displayWidth(titleText) - displayWidth(connLabel));

  const socket = options.socketPath === undefined || options.socketPath.length === 0 ? '(默认 socket)' : options.socketPath;
  return [
    `${title}${' '.repeat(gap)}${connBadge}`,
    palette.dim(rule()),
    [
      `${palette.gray('socket')} ${palette.dim(truncateToWidth(socket, 42))}`,
      `${palette.gray('会话')} ${palette.bold(String(sessions.length))}`,
      `${palette.gray('活跃')} ${activeCount > 0 ? palette.green(String(activeCount)) : palette.dim('0')}`,
      palette.dim(formatClock(now)),
    ].join('  '),
  ];
}

function renderSwitchBar(sessions: readonly LiveSessionSnapshot[], palette: Palette, now: number): string[] {
  const indexWidth = 3;
  const projectWidth = 16;
  const stateWidth = 10;
  const activityWidth = 8;
  // 2 lead + 6 cells + 5 double-space separators must stay within FRAME_WIDTH.
  const headlineWidth = Math.max(
    16,
    FRAME_WIDTH -
      (2 + indexWidth + 2 + projectWidth + 2 + stateWidth + 2 + activityWidth + 2 + 2 + 2),
  );

  const lines: string[] = [
    `${palette.bold(palette.cyan('会话切换'))} ${palette.dim('按最近活动倒序 · [1] 为焦点会话')}`,
    `  ${[
      padToWidth('#', indexWidth, 'right'),
      padToWidth('灯', 2),
      padToWidth('项目', projectWidth),
      padToWidth('状态', stateWidth),
      padToWidth('实时摘要', headlineWidth),
      padToWidth('活动', activityWidth, 'right'),
    ].join('  ')}`,
  ];

  sessions.forEach((session, index) => {
    const marker = index === 0 ? palette.cyan('▸') : ' ';
    const activity =
      session.activeTool === undefined
        ? formatAgo(now - session.lastActivityAt)
        : `⏱ ${formatElapsed(now - session.activeTool.startedAt)}`;
    const row = [
      padToWidth(`${marker}${index + 1}`, indexWidth, 'right'),
      padToWidth(healthGlyph(session), 2),
      padToWidth(session.projectName, projectWidth),
      padToWidth(stateLabel(session), stateWidth),
      padToWidth(collapse(session.headline), headlineWidth),
      padToWidth(activity, activityWidth, 'right'),
    ].join('  ');
    const tone = index === 0 ? (text: string) => palette.bold(text) : (text: string) => text;
    lines.push(tone(`  ${row}`.replace(/\s+$/u, '')));
  });

  return lines;
}

function renderStoryline(snapshot: LiveSessionSnapshot, palette: Palette): string[] {
  const episodes = snapshot.projection.episodes;
  const annotations = usableAnnotations(snapshot);
  const lines: string[] = [`${palette.bold(palette.cyan('阶段故事线'))} ${palette.dim(`(${episodes.length})`)}`];

  if (episodes.length === 0) {
    lines.push(`  ${palette.gray('还没有可识别的阶段 —— 等待第一条工具动作落盘')}`);
    return lines;
  }

  const shown = episodes.slice(-STORY_EPISODE_LIMIT);
  const hidden = episodes.length - shown.length;
  if (hidden > 0) {
    lines.push(`  ${palette.dim(`… 前 ${hidden} 个阶段已折叠，仅显示最近 ${shown.length} 个`)}`);
  }

  for (const episode of shown) {
    const turn = `T${String(episode.turnIndex + 1).padStart(2, '0')}`;
    const status =
      episode.ruleAlerts.length > 0
        ? palette.red(`⚠ ${episode.ruleAlerts.length} 告警`)
        : palette.green('✓ 无告警');
    lines.push(
      `  ${palette.gray(turn)} ${padToWidth(PHASE_LABEL[episode.phase] ?? episode.phase, 8)} ${evidenceBadge(
        episode,
        palette,
      )} ${palette.bold(String(episode.actionCount))} actions ${status}`,
    );
    const annotation = annotations.get(episode.id);
    if (annotation === undefined) {
      continue;
    }
    const stageTitle = annotation.stageTitle?.trim();
    if (stageTitle !== undefined && stageTitle.length > 0) {
      lines.push(`        ${palette.bold(palette.cyan(`▸ ${stageTitle}`))}`);
    }
    const changed = annotation.whatChanged?.trim();
    if (changed !== undefined && changed.length > 0) {
      lines.push(`        ${palette.gray('改动')} ${truncateToWidth(collapse(changed), RULE_WIDTH - 16)}`);
    }
    const decision = annotation.decisionNote?.trim();
    if (decision !== undefined && decision.length > 0) {
      lines.push(`        ${palette.gray('取舍')} ${palette.dim(truncateToWidth(collapse(decision), RULE_WIDTH - 16))}`);
    }
  }

  const narrated = shown.filter((episode) => annotations.has(episode.id)).length;
  if (narrated === 0) {
    lines.push(`  ${palette.dim('L2 叙事尚未产出 —— 用 --llm auto 启动 daemon 可实时补齐阶段标题')}`);
  }
  return lines;
}

function renderAlerts(snapshot: LiveSessionSnapshot, palette: Palette): string[] {
  const alerts = activeAlerts(snapshot);
  const resolvedCount = snapshot.projection.alerts.filter((alert) => alert.resolved === true).length;
  const lines: string[] = [
    `${palette.bold(palette.cyan('活跃告警'))} ${palette.dim(
      resolvedCount > 0 ? `(${alerts.length} 活跃 / ${resolvedCount} 已收敛)` : `(${alerts.length})`,
    )}`,
  ];
  if (alerts.length === 0) {
    lines.push(`  ${palette.green('✅ 没有命中确定性硬异常规则')}`);
    return lines;
  }
  for (const alert of alerts.slice(0, 3)) {
    const severity = alert.severity === 'alert' ? palette.red('ALERT') : palette.yellow('WATCH');
    lines.push(
      `  ${severity} ${palette.bold(alert.code)} ${palette.dim(`· 指标 ${alert.metricValue}/${alert.threshold}`)}  ${truncateToWidth(
        collapse(alert.title),
        RULE_WIDTH - 44,
      )}`,
    );
    lines.push(`        ${palette.gray(truncateToWidth(collapse(alert.detail), RULE_WIDTH - 8))}`);
  }
  if (alerts.length > 3) {
    lines.push(`  ${palette.dim(`… 其余 ${alerts.length - 3} 条告警已折叠`)}`);
  }
  return lines;
}

function renderSteering(snapshot: LiveSessionSnapshot, palette: Palette): string[] {
  const candidates = snapshot.projection.annotations
    .filter((annotation) => annotation.verificationStatus !== 'rejected_hallucination')
    .filter((annotation) => (annotation.steeringPrompt?.trim().length ?? 0) > 0)
    .sort((left, right) => right.createdAt - left.createdAt);
  const latest = candidates[0];
  const lines: string[] = [`${palette.bold(palette.cyan('一键纠偏药方'))}`];
  if (latest === undefined) {
    lines.push(`  ${palette.gray('暂无药方 —— 出现黄/红告警后 L2 会给出可执行纠偏动作')}`);
    return lines;
  }
  const steering = latest.steeringPrompt?.trim();
  if (steering === undefined || steering.length === 0) {
    return lines;
  }
  for (const row of steering.split('\n').slice(0, 3)) {
    lines.push(`  ${palette.cyan('│')} ${truncateToWidth(collapse(row), RULE_WIDTH - 6)}`);
  }
  return lines;
}

function renderFocus(sessions: readonly LiveSessionSnapshot[], palette: Palette, now: number): string[] {
  const focus = sessions[0];
  if (focus === undefined) {
    return [];
  }
  const tool = focus.activeTool;
  const toolDetail = tool?.detail === undefined ? undefined : truncateToWidth(collapse(tool.detail), RULE_WIDTH - 34);
  const toolLine =
    tool === undefined
      ? palette.dim('—')
      : `${palette.bold(tool.toolName)}${
          toolDetail === undefined ? '' : ` ${palette.dim('·')} ${toolDetail}`
        } ${palette.gray(`已运行 ${formatElapsed(now - tool.startedAt)}`)}`;

  const lines: string[] = [
    palette.dim(rule()),
    `${palette.bold(palette.cyan('焦点会话'))} ${palette.bold(`[1] ${focus.projectName}`)}  ${palette.dim(
      truncateToWidth(focus.cwd.length === 0 ? '(无工作目录)' : focus.cwd, 44),
    )}`,
    [
      `${palette.gray('状态')} ${palette.bold(stateLabel(focus))} ${palette.dim(focus.liveState)}`,
      `${palette.gray('健康')} ${healthGlyph(focus)} ${HEALTH_LABEL[focus.projection.health] ?? focus.projection.health}`,
      `${palette.gray('最近活动')} ${formatAgo(now - focus.lastActivityAt)}`,
    ].join('  ·  '),
    `${palette.gray('摘要')} ${palette.bold(palette.cyan(truncateToWidth(collapse(focus.headline), RULE_WIDTH - 8)))}`,
    `${palette.gray('工具')} ${toolLine}`,
  ];

  if (focus.waitingPrompt !== undefined) {
    lines.push(`${palette.gray('等待')} ${palette.yellow(truncateToWidth(collapse(focus.waitingPrompt), RULE_WIDTH - 8))}`);
  }
  if (focus.sourcePath !== undefined) {
    lines.push(`${palette.gray('来源')} ${palette.dim(truncateToWidth(focus.sourcePath, 66))}`);
  }
  if (focus.parentSessionId !== undefined) {
    const owner = focus.subagentType === undefined ? '子 Agent' : `子 Agent (${focus.subagentType})`;
    lines.push(`${palette.gray('归属')} ${palette.magenta(owner)} ${palette.dim(`← ${focus.parentSessionId}`)}`);
  }

  lines.push('');
  lines.push(...renderStoryline(focus, palette));
  lines.push('');
  lines.push(...renderAlerts(focus, palette));
  lines.push('');
  lines.push(...renderSteering(focus, palette));
  return lines;
}

function renderEmpty(palette: Palette, options: RenderLiveWatchOptions): string[] {
  const socketHint =
    options.socketPath === undefined
      ? 'daemon 默认 socket 路径'
      : truncateToWidth(options.socketPath, 52);
  return [
    palette.dim(rule()),
    '',
    `  ${palette.bold(palette.cyan('等待 Agent 活动…'))}`,
    `  ${palette.gray(`daemon 正在尾随 ~/.pi/agent/sessions/**/*.jsonl（${socketHint}）`)}`,
    `  ${palette.gray('下一次 Pi 会话写入工具动作时，这里会自动点亮。')}`,
    '',
    `  ${palette.yellow('提示')} ${palette.gray('安装 Pi 心跳扩展可获得「思考中 / 等待弹窗」等更细的实时状态：')}`,
    `        ${palette.dim('npm run replay -- install-pi-beacon')}`,
    '',
    `  ${palette.gray('若长时间无会话，请确认后台 daemon 已启动：')}`,
    `        ${palette.dim('npm run replay -- daemon')}`,
  ];
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Compose one full watch frame.
 *
 * Callers are expected to clear the screen (or use an alternate screen buffer)
 * before writing the frame; this function only produces text.
 */
export function renderLiveWatchFrame(
  sessions: readonly LiveSessionSnapshot[],
  options: RenderLiveWatchOptions = {},
): string {
  const palette = createPalette(options.noColor);
  const now = options.now ?? Date.now();
  const ordered = [...sessions].sort(
    (left, right) => right.lastActivityAt - left.lastActivityAt || left.sessionId.localeCompare(right.sessionId),
  );

  const blocks: string[][] = [renderHeader(ordered, options, palette, now)];
  blocks.push(
    ordered.length === 0
      ? renderEmpty(palette, options)
      : [...renderSwitchBar(ordered, palette, now), ...renderFocus(ordered, palette, now)],
  );
  blocks.push([
    palette.dim(rule()),
    palette.dim(
      `刷新 ${formatClock(now)} · Ctrl+C 退出 · 详情请用 npm run replay -- replay <path> --verbose`,
    ),
  ]);
  return blocks.map((block) => block.join('\n')).join('\n');
}
