import type {
  FactEvent,
  MulticaIssueContext,
  MulticaTriggerKind,
} from './types.js';

export interface MulticaWorkdirInfo {
  readonly workspaceId: string;
  readonly taskShortId: string;
  readonly subRepo?: string;
}

export interface MulticaPromptMeta {
  readonly issueId?: string;
  readonly triggerKind: MulticaTriggerKind;
  readonly triggerSummary?: string;
}

const MAX_TRIGGER_SUMMARY_CHARS = 120;
const OWNERSHIP_DEFAULT_SUMMARY = '处理新指派 Issue 任务';
const RUN_DEFAULT_SUMMARY = '执行 Multica 任务';

const MULTICA_WORKDIR_RE =
  /(?:^|\/)multica_workspaces\/([0-9a-fA-F-]{8,})\/([0-9a-fA-F-]{6,})\/workdir(?:\/([^/]+))?(?:\/|$)/i;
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
const ISSUE_FLAG_RE = /--issue(?:=|\s+)([A-Z][A-Z0-9]+-\d+)/u;
const WORKDIR_SUBREPO_RE = /\/workdir\/([^/\s'"]+)\//gu;
const REPOS_DIR_RE = /\.repos\/[^/\s'"]+\/([^/\s'"]+?)(?:\.git)?(?:\/|[\s'"]|$)/gu;

const EXCLUDED_REPO_SEGMENTS: ReadonlySet<string> = new Set([
  '.pi',
  '.git',
  '.agent_context',
  '.agentpulse',
  'att',
  'attachments',
  'tmp',
  'temp',
  'reply.md',
  'agents.md',
  'delivery.md',
  'readme.md',
  'issue_context.md',
]);

const DOC_OR_DATA_FILE_EXT_RE = /\.(?:md|txt|json|ya?ml|log|lock|toml)$/iu;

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

function isValidRepoSegment(segment: string | undefined): segment is string {
  if (segment === undefined) {
    return false;
  }
  const trimmed = segment.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..') {
    return false;
  }
  if (trimmed.startsWith('.')) {
    return false;
  }
  if (EXCLUDED_REPO_SEGMENTS.has(trimmed.toLowerCase())) {
    return false;
  }
  if (DOC_OR_DATA_FILE_EXT_RE.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * 解析 Multica 工作目录路径：
 * `/.../multica_workspaces/<workspaceId>/<taskShortId>/workdir[/<subRepo>]`
 */
export function parseMulticaWorkdirPath(cwd: string): MulticaWorkdirInfo | undefined {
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
    workspaceId,
    taskShortId,
    ...(subRepo === undefined ? {} : { subRepo }),
  };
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
 * 识别 Multica 提示词模板并提取 issueId、触发类型与干净的人话摘要。
 */
export function parseMulticaPromptMeta(raw: string): MulticaPromptMeta | undefined {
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

  let triggerKind: MulticaTriggerKind;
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
    ...(issueId === undefined ? {} : { issueId }),
    triggerKind,
    ...(normalizedSummary === undefined ? {} : { triggerSummary: normalizedSummary }),
  };
}

function extractRepoFromText(text: string): string | undefined {
  let candidate: string | undefined;

  REPOS_DIR_RE.lastIndex = 0;
  let reposMatch: RegExpExecArray | null;
  while ((reposMatch = REPOS_DIR_RE.exec(text)) !== null) {
    const rawName = reposMatch[1];
    if (rawName === undefined) {
      continue;
    }
    const parts = rawName.split('+').filter((part) => part.length > 0);
    const repoName = parts[parts.length - 1] ?? rawName;
    if (isValidRepoSegment(repoName)) {
      candidate = repoName;
    }
  }
  if (candidate !== undefined) {
    return candidate;
  }

  WORKDIR_SUBREPO_RE.lastIndex = 0;
  let workdirMatch: RegExpExecArray | null;
  while ((workdirMatch = WORKDIR_SUBREPO_RE.exec(text)) !== null) {
    const seg = workdirMatch[1];
    if (isValidRepoSegment(seg)) {
      candidate = seg;
    }
  }
  return candidate;
}

function extractFallbackIdentifier(command: string): string | undefined {
  const match = ISSUE_FLAG_RE.exec(command);
  return nonEmpty(match?.[1]);
}

/**
 * 纯领域聚合：结合工作目录、Layer 1 事实流和外部只读解析上下文，推导完整的 MulticaIssueContext。
 */
export function deriveMulticaContextFromFacts(
  cwd: string,
  events: readonly FactEvent[],
  existing?: MulticaIssueContext,
): MulticaIssueContext | undefined {
  const pathInfo = parseMulticaWorkdirPath(cwd);

  let promptMatched = false;
  let promptIssueId: string | undefined;
  let latestTriggerKind: MulticaTriggerKind | undefined;
  let latestTriggerSummary: string | undefined;
  let fallbackIdentifier: string | undefined;
  let actionTargetRepo: string | undefined;

  for (const event of events) {
    if (event.kind === 'user_prompt') {
      const meta = parseMulticaPromptMeta(event.text);
      if (meta !== undefined) {
        promptMatched = true;
        if (meta.issueId !== undefined) {
          promptIssueId = meta.issueId;
        }
        latestTriggerKind = meta.triggerKind;
        if (meta.triggerSummary !== undefined) {
          latestTriggerSummary = meta.triggerSummary;
        }
      }
      continue;
    }

    if (event.kind === 'action_started') {
      if (event.command !== undefined) {
        const cmdId = extractFallbackIdentifier(event.command);
        if (cmdId !== undefined) {
          fallbackIdentifier = cmdId;
        }
        const cmdRepo = extractRepoFromText(event.command);
        if (cmdRepo !== undefined) {
          actionTargetRepo = cmdRepo;
        }
      }
      if (event.targetPath !== undefined) {
        const pathRepo = extractRepoFromText(event.targetPath.replace(/\\/gu, '/'));
        if (pathRepo !== undefined) {
          actionTargetRepo = pathRepo;
        }
      }
    }
  }

  if (existing === undefined && pathInfo === undefined && !promptMatched) {
    return undefined;
  }

  const workspaceId = nonEmpty(existing?.workspaceId) ?? pathInfo?.workspaceId;
  const workspaceSlug = nonEmpty(existing?.workspaceSlug);
  const taskShortId = nonEmpty(existing?.taskShortId) ?? pathInfo?.taskShortId;
  const issueId = nonEmpty(existing?.issueId) ?? promptIssueId ?? '';
  const identifier = nonEmpty(existing?.identifier) ?? fallbackIdentifier;
  const title = nonEmpty(existing?.title);
  const status = nonEmpty(existing?.status);
  const statusCategory = nonEmpty(existing?.statusCategory);
  const assignee = nonEmpty(existing?.assignee);
  const triggerKind = latestTriggerKind ?? existing?.triggerKind;
  const triggerSummary = latestTriggerSummary ?? nonEmpty(existing?.triggerSummary);
  const subRepo = isValidRepoSegment(pathInfo?.subRepo) ? pathInfo.subRepo : undefined;
  const targetRepo = subRepo ?? actionTargetRepo ?? nonEmpty(existing?.targetRepo);
  const issueUrl = nonEmpty(existing?.issueUrl);
  const rootIssueId = nonEmpty(existing?.rootIssueId);
  const rootIdentifier = nonEmpty(existing?.rootIdentifier);
  const rootTitle = nonEmpty(existing?.rootTitle);
  const rootIssueUrl = nonEmpty(existing?.rootIssueUrl);
  const issueTree = existing?.issueTree;

  return {
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(workspaceSlug === undefined ? {} : { workspaceSlug }),
    ...(taskShortId === undefined ? {} : { taskShortId }),
    issueId,
    ...(identifier === undefined ? {} : { identifier }),
    ...(title === undefined ? {} : { title }),
    ...(status === undefined ? {} : { status }),
    ...(statusCategory === undefined ? {} : { statusCategory }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(triggerKind === undefined ? {} : { triggerKind }),
    ...(triggerSummary === undefined ? {} : { triggerSummary }),
    ...(targetRepo === undefined ? {} : { targetRepo }),
    ...(issueUrl === undefined ? {} : { issueUrl }),
    ...(rootIssueId === undefined ? {} : { rootIssueId }),
    ...(rootIdentifier === undefined ? {} : { rootIdentifier }),
    ...(rootTitle === undefined ? {} : { rootTitle }),
    ...(rootIssueUrl === undefined ? {} : { rootIssueUrl }),
    ...(issueTree === undefined ? {} : { issueTree }),
  };
}
