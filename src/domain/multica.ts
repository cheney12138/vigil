import type {
  FactEvent,
  MulticaIssueContext,
  MulticaOwnership,
  MulticaTriggerKind,
} from './types.js';

export interface ResolveMulticaIssueOwnershipInput {
  readonly currentUserId?: string;
  readonly currentUserEmail?: string;
  readonly currentUserName?: string;
  readonly responsibleUserId?: string;
  readonly initiatorUserId?: string;
  readonly assigneeType?: string;
  readonly assigneeId?: string;
  readonly assigneeName?: string;
  readonly creatorType?: string;
  readonly creatorId?: string;
  readonly labels?: readonly string[];
  readonly identityAliases?: readonly string[];
}

export interface MulticaOwnershipResolution {
  readonly ownership: MulticaOwnership;
  readonly ownerUserId?: string;
}

export interface ResolveWorkspaceOwnershipInput {
  readonly isMulticaWorkspace: boolean;
  readonly hasInteractiveWave: boolean;
  readonly multicaRequirement?: MulticaIssueContext;
  readonly waveIssues: readonly (MulticaIssueContext | undefined)[];
}

export interface WorkspaceOwnershipResolution {
  readonly ownership: MulticaOwnership;
  readonly ownerName?: string;
}

export interface MulticaWorkdirInfo {
  readonly workspaceId: string;
  readonly taskShortId: string;
  readonly subRepo?: string;
}

export interface MulticaWorkspacePathRef {
  readonly workspaceId: string;
  readonly taskShortId: string;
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
  'workdir',
  'workspace',
  'multica_workspaces',
  'reply.md',
  'agents.md',
  'delivery.md',
  'readme.md',
  'issue_context.md',
]);

const DOC_OR_DATA_FILE_EXT_RE = /\.(?:md|txt|json|ya?ml|log|lock|toml)$/iu;
const UUID_SEGMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LONG_HEX_SEGMENT_RE = /^[0-9a-f]{16,}$/iu;
const OPAQUE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  'workdir',
  'multica_workspaces',
]);
const SYSTEM_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'users',
  'home',
  'tmp',
  'var',
  'private',
  'volumes',
  'opt',
  'etc',
  'usr',
  'system',
  'library',
  'applications',
]);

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

export function isNoiseProjectSegment(segment: string | undefined): boolean {
  if (segment === undefined) {
    return true;
  }
  const trimmed = segment.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..' || trimmed.startsWith('.')) {
    return true;
  }
  if (UUID_SEGMENT_RE.test(trimmed) || LONG_HEX_SEGMENT_RE.test(trimmed)) {
    return true;
  }
  return OPAQUE_DIR_SEGMENTS.has(trimmed.toLowerCase());
}

/**
 * 从工作目录推导可读项目名：过滤 UUID、长 hex 串及 `workdir`/`multica_workspaces` 占位目录，
 * 必要时向上查找有意义的父目录，找不到时兜底为 `'Multica 工作区'` 或 `'工作区'`。
 */
export function resolveProjectNameFromCwd(cwd: string): string {
  const normalized = cwd.replace(/\\/gu, '/').replace(/\/+$/u, '').trim();
  if (normalized.length === 0) {
    return 'unknown';
  }
  if (/^\/(?:Users|home)\/[^/]+$/u.test(normalized)) {
    return '~ 主目录';
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return 'unknown';
  }
  const tail = segments[segments.length - 1]!;
  if (!isNoiseProjectSegment(tail)) {
    return tail;
  }

  const multicaIndex = segments.findIndex(
    (segment) => segment.toLowerCase() === 'multica_workspaces',
  );
  if (multicaIndex >= 0) {
    const workdirIndex = segments.findIndex(
      (segment, index) => index > multicaIndex && segment.toLowerCase() === 'workdir',
    );
    if (workdirIndex >= 0) {
      for (let index = segments.length - 1; index > workdirIndex; index -= 1) {
        const candidate = segments[index]!;
        if (!isNoiseProjectSegment(candidate) && candidate.toLowerCase() !== 'workspace') {
          return candidate;
        }
      }
    }
    return 'Multica 工作区';
  }

  const isPosixHomeRoot =
    normalized.startsWith('/') &&
    segments.length >= 2 &&
    (segments[0] === 'Users' || segments[0] === 'home');

  for (let index = segments.length - 2; index >= 0; index -= 1) {
    if (isPosixHomeRoot && index <= 1) {
      continue;
    }
    const candidate = segments[index]!;
    if (
      isNoiseProjectSegment(candidate) ||
      SYSTEM_ROOT_SEGMENTS.has(candidate.toLowerCase())
    ) {
      continue;
    }
    return candidate;
  }

  return '工作区';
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
  if (UUID_SEGMENT_RE.test(trimmed) || LONG_HEX_SEGMENT_RE.test(trimmed)) {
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

/**
 * 从任意文本（prompt、路径或工具详情）中提取首次出现的
 * `multica_workspaces/<workspaceId>/<taskShortId>` 引用（支持有无 `/workdir`）。
 */
export function extractMulticaWorkspaceRefFromText(
  text: string | undefined,
): MulticaWorkspacePathRef | undefined {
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
      return { workspaceId, taskShortId };
    }
  }
  return undefined;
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
  const existingTargetRepo = isValidRepoSegment(existing?.targetRepo)
    ? nonEmpty(existing?.targetRepo)
    : undefined;
  const targetRepo = subRepo ?? actionTargetRepo ?? existingTargetRepo;
  const issueUrl = nonEmpty(existing?.issueUrl);
  const rootIssueId = nonEmpty(existing?.rootIssueId);
  const rootIdentifier = nonEmpty(existing?.rootIdentifier);
  const rootTitle = nonEmpty(existing?.rootTitle);
  const rootIssueUrl = nonEmpty(existing?.rootIssueUrl);
  const issueTree = existing?.issueTree;
  const ownership = existing?.ownership;
  const ownerUserId = nonEmpty(existing?.ownerUserId);
  const ownerName = nonEmpty(existing?.ownerName);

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
    ...(ownership === undefined ? {} : { ownership }),
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
    ...(ownerName === undefined ? {} : { ownerName }),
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

function normalizeAliasToken(raw: string | undefined): string | undefined {
  const trimmed = nonEmpty(raw);
  if (trimmed === undefined) {
    return undefined;
  }
  const stripped = trimmed.replace(/^@+/u, '').trim().toLowerCase();
  return stripped.length === 0 ? undefined : stripped;
}

function collectIdentityAliasSet(input: ResolveMulticaIssueOwnershipInput): Set<string> {
  const aliases = new Set<string>();
  const addToken = (raw: string | undefined): void => {
    const token = normalizeAliasToken(raw);
    if (token !== undefined) {
      aliases.add(token);
    }
  };

  if (input.identityAliases !== undefined) {
    for (const alias of input.identityAliases) {
      addToken(alias);
    }
  }
  addToken(input.currentUserName);

  const email = nonEmpty(input.currentUserEmail);
  if (email !== undefined) {
    addToken(email);
    const atIdx = email.indexOf('@');
    if (atIdx > 0) {
      addToken(email.slice(0, atIdx));
    }
  }

  return aliases;
}

/**
 * 纯领域算法：基于责任人、发起人、指派人、创建者与本地身份别名推导 Multica Issue 归属。
 */
export function resolveMulticaIssueOwnership(
  input: ResolveMulticaIssueOwnershipInput,
): MulticaOwnershipResolution {
  const currentUserId = nonEmpty(input.currentUserId);
  const responsibleUserId = nonEmpty(input.responsibleUserId);
  const initiatorUserId = nonEmpty(input.initiatorUserId);
  const assigneeType = nonEmpty(input.assigneeType)?.toLowerCase();
  const assigneeId = assigneeType === 'member' ? nonEmpty(input.assigneeId) : undefined;
  const creatorType = nonEmpty(input.creatorType)?.toLowerCase();
  const creatorId = creatorType === 'member' ? nonEmpty(input.creatorId) : undefined;

  const memberCandidates = [
    responsibleUserId,
    initiatorUserId,
    assigneeId,
    creatorId,
  ].filter((id): id is string => id !== undefined);

  if (currentUserId !== undefined && memberCandidates.length > 0) {
    const primaryOwnerId = memberCandidates[0]!;
    return {
      ownership: primaryOwnerId === currentUserId ? 'mine' : 'others',
      ownerUserId: primaryOwnerId,
    };
  }

  const fallbackOwnerUserId = memberCandidates[0];
  const aliases = collectIdentityAliasSet(input);
  if (aliases.size > 0) {
    const assigneeToken = normalizeAliasToken(input.assigneeName);
    if (assigneeToken !== undefined && aliases.has(assigneeToken)) {
      return {
        ownership: 'mine',
        ...(fallbackOwnerUserId === undefined ? {} : { ownerUserId: fallbackOwnerUserId }),
      };
    }
    if (input.labels !== undefined) {
      for (const label of input.labels) {
        const labelToken = normalizeAliasToken(label);
        if (labelToken !== undefined && aliases.has(labelToken)) {
          return {
            ownership: 'mine',
            ...(fallbackOwnerUserId === undefined ? {} : { ownerUserId: fallbackOwnerUserId }),
          };
        }
      }
    }
  }

  return {
    ownership: 'unknown',
    ...(fallbackOwnerUserId === undefined ? {} : { ownerUserId: fallbackOwnerUserId }),
  };
}

/**
 * 纯领域算法：聚合工作区级 Multica 归属与负责人展示名。
 */
export function resolveWorkspaceOwnership(
  input: ResolveWorkspaceOwnershipInput,
): WorkspaceOwnershipResolution {
  if (!input.isMulticaWorkspace || input.hasInteractiveWave) {
    return { ownership: 'mine' };
  }

  const ownerName =
    nonEmpty(input.multicaRequirement?.ownerName) ??
    nonEmpty(input.waveIssues.find((issue) => nonEmpty(issue?.ownerName) !== undefined)?.ownerName);

  const isMine =
    input.multicaRequirement?.ownership === 'mine' ||
    input.waveIssues.some((issue) => issue?.ownership === 'mine');
  if (isMine) {
    return {
      ownership: 'mine',
      ...(ownerName === undefined ? {} : { ownerName }),
    };
  }

  const isOthers =
    input.multicaRequirement?.ownership === 'others' ||
    input.waveIssues.some((issue) => issue?.ownership === 'others');
  if (isOthers) {
    return {
      ownership: 'others',
      ...(ownerName === undefined ? {} : { ownerName }),
    };
  }

  return {
    ownership: 'unknown',
    ...(ownerName === undefined ? {} : { ownerName }),
  };
}
