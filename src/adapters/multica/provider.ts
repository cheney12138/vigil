import type {
  ExternalTaskPromptMeta,
  ExternalTaskProviderParser,
  ExternalTaskTriggerKind,
  ExternalTaskWorkdirInfo,
  ExternalTaskWorkspacePathRef,
} from '../../domain/types.js';

const MAX_TRIGGER_SUMMARY_CHARS = 120;
const OWNERSHIP_DEFAULT_SUMMARY = '处理新指派 Issue 任务';
const RUN_DEFAULT_SUMMARY = '执行 Multica 任务';

const MULTICA_WORKDIR_RE =
  /(?:^|\/)multica_workspaces\/([0-9a-fA-F-]{8,})\/([0-9a-fA-F-]{6,})\/workdir(?:\/([^/]+))?(?:\/|$)/i;
const MULTICA_WORKSPACE_REF_RE =
  /(?:^|[\s'"`(,:]|file:\/\/)(?:\/[^\s'"`()]*?)?multica_workspaces\/([0-9a-fA-F-]{8,})\/([0-9a-fA-F-]{6,})(?:\/|[\s'"`),.;:]|$)/giu;
const MULTICA_HEADER_RE =
  /You are running as a local coding agent for a Multica workspace\./iu;
const ASSIGNED_ISSUE_ID_RE =
  /Your assigned issue ID is:\s*([0-9a-fA-F-]{8,})/iu;
const MULTICA_CLI_UUID_RE =
  /\bmultica\s+issue\s+(?:get|tree|update|comment)\s+([0-9a-fA-F]{8}-[0-9a-fA-F-]{8,})/iu;
const WAKEUP_HEADER_RE =
  /\[WAKEUP\]\s*Wakeup\s+[0-9a-fA-F-]+\s+triggered\.\s*Instruction:/iu;
const NEW_COMMENT_DETECT_RE =
  /\[NEW COMMENT\][\s\S]*(?:Focus on THIS comment|multica\s+issue\b)/iu;
const MULTICA_STRUCTURED_PROMPT_PREFIX_RE =
  /^(?:\[?Multica(?:\s+(?:Autopilot|Task|Issue|Agent|Runner|Workspace)\b|:)|\[WAKEUP\]\s*Wakeup\s+[0-9a-fA-F-]+\s+triggered\.|You are running as a local coding agent for a Multica workspace\.)/iu;

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clipSummary(text: string, max = MAX_TRIGGER_SUMMARY_CHARS): string {
  const collapsed = collapseWhitespace(text);
  if (collapsed.length <= max) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function extractWakeupSummary(text: string): string | undefined {
  const wakeupIdx = text.search(/\[WAKEUP\]/iu);
  const scope = wakeupIdx >= 0 ? text.slice(wakeupIdx) : text;
  const instrMatch = /Instruction\s*[:：]\s*/iu.exec(scope);
  if (instrMatch === null) {
    return undefined;
  }
  let body = scope.slice(instrMatch.index + instrMatch[0].length);
  const stopMatch =
    /(?:^|\n|\s)(?:Trigger facts\s*[:：]?|Start by running\b|Your assigned issue ID is:|(?:\*\*)?Turn mode:|You are running as a local coding agent\b|---+$)/imu.exec(
      body,
    );
  if (stopMatch !== null) {
    body = body.slice(0, stopMatch.index);
  }
  let collapsed = collapseWhitespace(body);
  if (collapsed.length === 0) {
    return undefined;
  }
  const withoutLongNote = collapsed
    .replace(/(?:（(?:醒来[^）]*|[^）]{12,})）|\((?:[^)]{15,})\))\s*$/u, '')
    .trim();
  if (withoutLongNote.length >= 4) {
    collapsed = withoutLongNote;
  }
  return clipSummary(collapsed);
}

function extractCommentSummary(text: string): string | undefined {
  const commentIdx = text.search(/\[NEW COMMENT\]/iu);
  const fromMarker = commentIdx >= 0 ? text.slice(commentIdx) : text;
  const stopMatch =
    /(?:^|\n|\s)(?:Start by running\b|Your assigned issue ID is:|(?:\*\*)?Turn mode:|You are running as a local coding agent\b)/imu.exec(
      fromMarker,
    );
  const scoped = stopMatch !== null ? fromMarker.slice(0, stopMatch.index) : fromMarker;

  const quotedLines: string[] = [];
  for (const rawLine of scoped.split('\n')) {
    const quoteMatch = /^[ \t]*>[ \t]?(.*)$/u.exec(rawLine);
    if (quoteMatch !== null) {
      const content = (quoteMatch[1] ?? '').trim();
      if (content.length > 0) {
        quotedLines.push(content);
      }
    }
  }
  if (quotedLines.length > 0) {
    return clipSummary(quotedLines.join(' '));
  }

  const focusMatch = /Focus on THIS comment\b/iu.exec(scoped);
  if (focusMatch !== null) {
    let afterFocus = scoped.slice(focusMatch.index + focusMatch[0].length);
    afterFocus = afterFocus.replace(/^\s*(?:\([^)\n]*\))?\s*[:：.\-—]*\s*/u, '');
    const cleaned = collapseWhitespace(afterFocus);
    if (cleaned.length > 0) {
      return clipSummary(cleaned);
    }
  }

  const withoutHeader = scoped
    .replace(/^\[NEW COMMENT\][^\n]*(?:\n|$)/iu, '')
    .replace(/^[^\n]*\bcommented on\b[^\n]*(?:\n|$)/iu, '');
  const fallback = collapseWhitespace(withoutHeader);
  return fallback.length > 0 ? clipSummary(fallback) : undefined;
}

function stripMulticaBoilerplateLines(text: string): string {
  const startByRunningMatch = /(?:^|\n)[ \t]*Start by running\b/iu.exec(text);
  const beforeFooter =
    startByRunningMatch !== null ? text.slice(0, startByRunningMatch.index) : text;
  const kept: string[] = [];
  for (const rawLine of beforeFooter.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || /^-{3,}$/u.test(line)) {
      continue;
    }
    if (
      /^You are running as a local coding agent for a Multica workspace\./iu.test(line) ||
      /^Your assigned issue ID is:\s*[0-9a-fA-F-]{8,}/iu.test(line) ||
      /^(?:\*\*)?Turn mode:\s*[A-Za-z]+\.?(?:\*\*)?/iu.test(line) ||
      /^Follow the [A-Za-z-]+ block in your runtime workflow file/iu.test(line) ||
      /^Comment history is a two-stage bounded read\b/iu.test(line) ||
      /^Start by running\b/iu.test(line)
    ) {
      continue;
    }
    kept.push(line);
  }
  return collapseWhitespace(kept.join(' '));
}

function extractOwnershipOrRunSummary(
  text: string,
  triggerKind: 'ownership' | 'run',
): string {
  const remaining = stripMulticaBoilerplateLines(text);
  if (remaining.length >= 2) {
    return clipSummary(remaining);
  }
  return triggerKind === 'ownership' ? OWNERSHIP_DEFAULT_SUMMARY : RUN_DEFAULT_SUMMARY;
}

/**
 * 解析 Multica 工作目录路径：
 * `/.../multica_workspaces/<workspaceId>/<taskShortId>/workdir[/<subRepo>]`
 */
export function parseMulticaWorkdirPath(cwd: string): ExternalTaskWorkdirInfo | undefined {
  if (typeof cwd !== 'string') {
    return undefined;
  }
  const normalized = cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
  if (normalized.length === 0) {
    return undefined;
  }
  const match = MULTICA_WORKDIR_RE.exec(normalized);
  if (match === null) {
    return undefined;
  }
  const workspaceId = match[1];
  const taskShortId = match[2];
  if (workspaceId === undefined || taskShortId === undefined) {
    return undefined;
  }
  const rawSubRepo = match[3];
  const subRepo =
    rawSubRepo !== undefined && rawSubRepo.length > 0 && rawSubRepo !== '.' && rawSubRepo !== '..'
      ? rawSubRepo
      : undefined;
  return {
    provider: 'multica',
    providerLabel: 'Multica',
    workspaceId,
    taskShortId,
    ...(subRepo === undefined ? {} : { subRepo }),
  };
}

/**
 * 从任意文本（prompt、路径或工具详情）中提取首次出现的
 * `multica_workspaces/<workspaceId>/<taskShortId>` 引用（支持有无 `/workdir`）。
 */
export function extractMulticaWorkspaceRefFromText(
  text: string | undefined,
): ExternalTaskWorkspacePathRef | undefined {
  if (typeof text !== 'string' || text.length === 0) {
    return undefined;
  }
  const normalized = text.replace(/\\/gu, '/');
  MULTICA_WORKSPACE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MULTICA_WORKSPACE_REF_RE.exec(normalized)) !== null) {
    const workspaceId = match[1];
    const taskShortId = match[2];
    if (
      workspaceId !== undefined &&
      taskShortId !== undefined &&
      /[0-9a-fA-F]/u.test(workspaceId) &&
      /[0-9a-fA-F]/u.test(taskShortId)
    ) {
      return {
        provider: 'multica',
        workspaceId,
        taskShortId,
      };
    }
  }
  return undefined;
}

/**
 * 识别 Multica 提示词模板并提取 issueId、触发类型与干净的人话摘要。
 */
export function parseMulticaPromptMeta(raw: string): ExternalTaskPromptMeta | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const text = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim();
  if (text.length === 0) {
    return undefined;
  }

  const hasHeader = MULTICA_HEADER_RE.test(text);
  const issueIdMatch = ASSIGNED_ISSUE_ID_RE.exec(text);
  const hasWakeup = WAKEUP_HEADER_RE.test(text);
  const hasNewComment = NEW_COMMENT_DETECT_RE.test(text);

  if (!hasHeader && issueIdMatch === null && !hasWakeup && !hasNewComment) {
    return undefined;
  }

  const cliIssueMatch = issueIdMatch === null ? MULTICA_CLI_UUID_RE.exec(text) : null;
  const issueId = nonEmpty(issueIdMatch?.[1] ?? cliIssueMatch?.[1]);

  let triggerKind: ExternalTaskTriggerKind;
  if (/\[WAKEUP\]/iu.test(text)) {
    triggerKind = 'wakeup';
  } else if (/\[NEW COMMENT\]/iu.test(text)) {
    triggerKind = 'comment';
  } else if (/Turn mode:\s*Ownership/iu.test(text)) {
    triggerKind = 'ownership';
  } else {
    triggerKind = 'run';
  }

  let triggerSummary: string | undefined;
  if (triggerKind === 'wakeup') {
    triggerSummary = extractWakeupSummary(text) ?? stripMulticaBoilerplateLines(text);
  } else if (triggerKind === 'comment') {
    triggerSummary = extractCommentSummary(text) ?? stripMulticaBoilerplateLines(text);
  } else {
    triggerSummary = extractOwnershipOrRunSummary(text, triggerKind);
  }

  const normalizedSummary = nonEmpty(triggerSummary);
  return {
    provider: 'multica',
    providerLabel: 'Multica',
    ...(issueId === undefined ? {} : { issueId }),
    triggerKind,
    ...(normalizedSummary === undefined ? {} : { triggerSummary: normalizedSummary }),
  };
}

/**
 * 判断工作目录是否属于 Multica 无窗托管编排运行时。
 */
export function isMulticaHeadlessWorkdir(cwd: string | undefined): boolean {
  if (typeof cwd !== 'string') {
    return false;
  }
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length === 0) {
    return false;
  }
  return (
    parseMulticaWorkdirPath(normalized) !== undefined ||
    normalized.includes('/multica_workspaces/') ||
    normalized.startsWith('multica_workspaces/')
  );
}

/**
 * 判断提示词是否命中严格锚定的 Multica 结构化信封头。
 */
export function matchesMulticaStructuredPrompt(prompt: string): boolean {
  if (typeof prompt !== 'string') {
    return false;
  }
  const trimmed = prompt.trim();
  return trimmed.length > 0 && MULTICA_STRUCTURED_PROMPT_PREFIX_RE.test(trimmed);
}

/**
 * 判断环境变量是否指向 Multica 无窗托管进程。
 */
export function isMulticaHeadlessEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env['MULTICA_ISSUE_ID']?.trim()) || Boolean(env['MULTICA_WORKSPACE_ID']?.trim());
}

/**
 * Multica 平台外部任务解析器薄适配器（实现 `ExternalTaskProviderParser`）。
 */
export const multicaExternalTaskProvider: ExternalTaskProviderParser = {
  provider: 'multica',
  providerLabel: 'Multica',
  agentTypeDisplayLabel: 'Multica (Pi)',
  defaultWorkdirProjectName: 'Multica 工作区',
  opaqueWorkdirSegments: ['multica_workspaces'],
  excludedRepoSegments: ['multica_workspaces'],
  isGenericPromptSummary: (summary: string) => summary.trim() === '执行 Multica 任务',
  parseWorkdirPath: parseMulticaWorkdirPath,
  extractWorkspaceRefFromText: extractMulticaWorkspaceRefFromText,
  parsePromptMeta: parseMulticaPromptMeta,
  isHeadlessWorkdir: isMulticaHeadlessWorkdir,
  matchesStructuredHeadlessPrompt: matchesMulticaStructuredPrompt,
};
