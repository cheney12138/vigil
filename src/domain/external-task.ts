import type {
  ExternalTaskContext,
  ExternalTaskOwnership,
  ExternalTaskPromptMeta,
  ExternalTaskProviderParser,
  ExternalTaskTriggerKind,
  ExternalTaskWorkdirInfo,
  ExternalTaskWorkspacePathRef,
  FactEvent,
} from './types.js';

export interface ResolveExternalTaskOwnershipInput {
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

export interface ExternalTaskOwnershipResolution {
  readonly ownership: ExternalTaskOwnership;
  readonly ownerUserId?: string;
}

export interface ResolveWorkspaceOwnershipInput {
  readonly isExternalTaskWorkspace: boolean;
  readonly hasInteractiveWave: boolean;
  readonly externalTaskRequirement?: ExternalTaskContext;
  readonly waveTasks: readonly (ExternalTaskContext | undefined)[];
}

export interface WorkspaceOwnershipResolution {
  readonly ownership: ExternalTaskOwnership;
  readonly ownerName?: string;
}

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
const OPAQUE_DIR_SEGMENTS: ReadonlySet<string> = new Set(['workdir']);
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

const NON_EXTERNAL_WORKSPACE_PREFIXES: readonly string[] = [
  'session:',
  'local:',
  'file:',
  'http:',
  'https:',
];
const GENERIC_EXTERNAL_PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{1,23}:.+/u;

const ISSUE_FLAG_RE = /--issue(?:=|\s+)([A-Z][A-Z0-9]+-\d+)/u;
const WORKDIR_SUBREPO_RE = /\/workdir\/([^/\s'"]+)\//gu;
const REPOS_DIR_RE = /\.repos\/[^/\s'"]+\/([^/\s'"]+?)(?:\.git)?(?:\/|[\s'"]|$)/gu;

const GENERIC_PROMPT_SUMMARIES: ReadonlySet<string> = new Set([
  '处理新指派 Issue 任务',
  '处理收件箱里的消息',
  '执行外部任务',
  '执行后台任务',
]);

const registeredParsers: ExternalTaskProviderParser[] = [];

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeProviderId(provider: string | undefined): string | undefined {
  const trimmed = nonEmpty(provider);
  return trimmed?.toLowerCase();
}

function resolveActiveParsers(
  parsers?: readonly ExternalTaskProviderParser[],
): readonly ExternalTaskProviderParser[] {
  return parsers ?? registeredParsers;
}

// ============================================================================
// Pure In-Memory External Task Provider Parser Registry (0 I/O)
// ============================================================================

export function registerExternalTaskProvider(parser: ExternalTaskProviderParser): void {
  const key = normalizeProviderId(parser.provider);
  if (key === undefined) {
    return;
  }
  const existingIdx = registeredParsers.findIndex(
    (entry) => normalizeProviderId(entry.provider) === key,
  );
  if (existingIdx >= 0) {
    registeredParsers[existingIdx] = parser;
  } else {
    registeredParsers.push(parser);
  }
}

export function unregisterExternalTaskProvider(provider: string): void {
  const key = normalizeProviderId(provider);
  if (key === undefined) {
    return;
  }
  for (let i = registeredParsers.length - 1; i >= 0; i -= 1) {
    if (normalizeProviderId(registeredParsers[i]!.provider) === key) {
      registeredParsers.splice(i, 1);
    }
  }
}

export function listExternalTaskProviders(): readonly ExternalTaskProviderParser[] {
  return [...registeredParsers];
}

export function clearExternalTaskProviders(): void {
  registeredParsers.length = 0;
}

export function resetExternalTaskProviders(
  parsers?: readonly ExternalTaskProviderParser[],
): void {
  registeredParsers.length = 0;
  if (parsers !== undefined) {
    for (const parser of parsers) {
      registerExternalTaskProvider(parser);
    }
  }
}

export function getExternalTaskProviderById(
  provider: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): ExternalTaskProviderParser | undefined {
  const key = normalizeProviderId(provider);
  if (key === undefined) {
    return undefined;
  }
  return resolveActiveParsers(parsers).find(
    (parser) => normalizeProviderId(parser.provider) === key,
  );
}

export function getExternalTaskProviderAgentLabel(
  agentType: string,
  parsers?: readonly ExternalTaskProviderParser[],
): string | undefined {
  const parser = getExternalTaskProviderById(agentType, parsers);
  if (parser === undefined) {
    return undefined;
  }
  return nonEmpty(parser.agentTypeDisplayLabel) ?? nonEmpty(parser.providerLabel);
}

// ============================================================================
// Provider-Agnostic Parsing & Workspace ID Utilities
// ============================================================================

export function parseExternalTaskWorkdirPath(
  cwd: string,
  parsers?: readonly ExternalTaskProviderParser[],
): ExternalTaskWorkdirInfo | undefined {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    return undefined;
  }
  for (const parser of resolveActiveParsers(parsers)) {
    const info = parser.parseWorkdirPath(cwd);
    if (info !== undefined) {
      const provider = nonEmpty(info.provider) ?? parser.provider;
      const providerLabel = nonEmpty(info.providerLabel) ?? nonEmpty(parser.providerLabel);
      return {
        ...info,
        provider,
        ...(providerLabel === undefined ? {} : { providerLabel }),
      };
    }
  }
  return undefined;
}

export function extractExternalTaskWorkspaceRefFromText(
  text: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): ExternalTaskWorkspacePathRef | undefined {
  if (typeof text !== 'string' || text.length === 0) {
    return undefined;
  }
  for (const parser of resolveActiveParsers(parsers)) {
    const ref = parser.extractWorkspaceRefFromText(text);
    if (ref !== undefined) {
      return {
        ...ref,
        provider: nonEmpty(ref.provider) ?? parser.provider,
      };
    }
  }
  return undefined;
}

export function parseExternalTaskPromptMeta(
  raw: string,
  parsers?: readonly ExternalTaskProviderParser[],
): ExternalTaskPromptMeta | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return undefined;
  }
  for (const parser of resolveActiveParsers(parsers)) {
    const meta = parser.parsePromptMeta(raw);
    if (meta !== undefined) {
      const provider = nonEmpty(meta.provider) ?? parser.provider;
      const providerLabel = nonEmpty(meta.providerLabel) ?? nonEmpty(parser.providerLabel);
      return {
        ...meta,
        provider,
        ...(providerLabel === undefined ? {} : { providerLabel }),
      };
    }
  }
  return undefined;
}

export function isGenericExternalTaskPromptSummary(
  text: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): boolean {
  if (typeof text !== 'string') {
    return false;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (GENERIC_PROMPT_SUMMARIES.has(trimmed)) {
    return true;
  }
  return resolveActiveParsers(parsers).some(
    (parser) => parser.isGenericPromptSummary?.(trimmed) === true,
  );
}

export function isExternalTaskWorkspaceId(
  workspaceId: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): boolean {
  const trimmed = nonEmpty(workspaceId);
  if (trimmed === undefined || trimmed.startsWith('/') || trimmed.startsWith('~')) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  for (const prefix of NON_EXTERNAL_WORKSPACE_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return false;
    }
  }
  if (lower.startsWith('task:')) {
    return true;
  }
  for (const parser of resolveActiveParsers(parsers)) {
    const pid = normalizeProviderId(parser.provider);
    if (pid !== undefined && lower.startsWith(`${pid}:`)) {
      return true;
    }
  }
  return GENERIC_EXTERNAL_PROVIDER_ID_RE.test(lower);
}

export function extractExternalTaskProviderFromWorkspaceId(
  workspaceId: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): string | undefined {
  if (!isExternalTaskWorkspaceId(workspaceId, parsers)) {
    return undefined;
  }
  const trimmed = workspaceId!.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) {
    return undefined;
  }
  return trimmed.slice(0, colonIdx).toLowerCase();
}

export function formatExternalTaskWorkspaceId(
  provider: string | undefined,
  rootKey: string,
): string {
  const normalizedProvider = normalizeProviderId(provider) ?? 'task';
  return `${normalizedProvider}:${rootKey}`;
}

export function isNoiseProjectSegment(
  segment: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): boolean {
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
  const lower = trimmed.toLowerCase();
  if (OPAQUE_DIR_SEGMENTS.has(lower)) {
    return true;
  }
  return resolveActiveParsers(parsers).some(
    (parser) => parser.opaqueWorkdirSegments?.some((seg) => seg.toLowerCase() === lower) === true,
  );
}

function findMeaningfulWorkdirChildSegment(
  segments: readonly string[],
  activeParsers: readonly ExternalTaskProviderParser[],
): string | undefined {
  const workdirIndex = segments.findIndex((segment) => segment.toLowerCase() === 'workdir');
  if (workdirIndex < 0) {
    return undefined;
  }
  for (let index = segments.length - 1; index > workdirIndex; index -= 1) {
    const candidate = segments[index]!;
    if (
      !isNoiseProjectSegment(candidate, activeParsers) &&
      candidate.toLowerCase() !== 'workspace'
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * 从工作目录推导可读项目名：过滤 UUID、长 hex 串及 `workdir` 等平台占位目录，
 * 必要时向上查找有意义的父目录，找不到时兜底为对应平台的默认工作区名或 `'工作区'`。
 */
export function resolveProjectNameFromCwd(
  cwd: string,
  parsers?: readonly ExternalTaskProviderParser[],
): string {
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
  const activeParsers = resolveActiveParsers(parsers);
  const tail = segments[segments.length - 1]!;
  if (!isNoiseProjectSegment(tail, activeParsers)) {
    return tail;
  }

  const parsedWorkdir = parseExternalTaskWorkdirPath(normalized, activeParsers);
  if (parsedWorkdir !== undefined) {
    if (
      parsedWorkdir.subRepo !== undefined &&
      !isNoiseProjectSegment(parsedWorkdir.subRepo, activeParsers) &&
      parsedWorkdir.subRepo.toLowerCase() !== 'workspace'
    ) {
      return parsedWorkdir.subRepo;
    }
    const child = findMeaningfulWorkdirChildSegment(segments, activeParsers);
    if (child !== undefined) {
      return child;
    }
    const matchedParser = getExternalTaskProviderById(parsedWorkdir.provider, activeParsers);
    return nonEmpty(matchedParser?.defaultWorkdirProjectName) ?? '外部任务工作区';
  }

  const headlessParser = activeParsers.find(
    (parser) => parser.isHeadlessWorkdir?.(normalized) === true,
  );
  if (headlessParser !== undefined) {
    const child = findMeaningfulWorkdirChildSegment(segments, activeParsers);
    if (child !== undefined) {
      return child;
    }
    return nonEmpty(headlessParser.defaultWorkdirProjectName) ?? '外部任务工作区';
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
      isNoiseProjectSegment(candidate, activeParsers) ||
      SYSTEM_ROOT_SEGMENTS.has(candidate.toLowerCase())
    ) {
      continue;
    }
    return candidate;
  }

  return '工作区';
}

function isValidRepoSegment(
  segment: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): segment is string {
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
  const lower = trimmed.toLowerCase();
  if (EXCLUDED_REPO_SEGMENTS.has(lower)) {
    return false;
  }
  for (const parser of resolveActiveParsers(parsers)) {
    if (
      parser.excludedRepoSegments?.some((seg) => seg.toLowerCase() === lower) === true ||
      parser.opaqueWorkdirSegments?.some((seg) => seg.toLowerCase() === lower) === true
    ) {
      return false;
    }
  }
  if (DOC_OR_DATA_FILE_EXT_RE.test(trimmed)) {
    return false;
  }
  return true;
}

function extractRepoFromText(
  text: string,
  parsers?: readonly ExternalTaskProviderParser[],
): string | undefined {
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
    if (isValidRepoSegment(repoName, parsers)) {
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
    if (isValidRepoSegment(seg, parsers)) {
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
 * 纯领域聚合：结合工作目录、Layer 1 事实流和外部只读解析上下文，推导完整的 ExternalTaskContext。
 */
export function deriveExternalTaskContextFromFacts(
  cwd: string,
  events: readonly FactEvent[],
  existing?: ExternalTaskContext,
  parsers?: readonly ExternalTaskProviderParser[],
): ExternalTaskContext | undefined {
  const activeParsers = resolveActiveParsers(parsers);
  const pathInfo = parseExternalTaskWorkdirPath(cwd, activeParsers);

  let promptMatched = false;
  let promptProvider: string | undefined;
  let promptProviderLabel: string | undefined;
  let promptIssueId: string | undefined;
  let promptIdentifier: string | undefined;
  let latestTriggerKind: ExternalTaskTriggerKind | undefined;
  let latestTriggerSummary: string | undefined;
  let fallbackIdentifier: string | undefined;
  let actionTargetRepo: string | undefined;

  for (const event of events) {
    if (event.kind === 'user_prompt') {
      const meta = parseExternalTaskPromptMeta(event.text, activeParsers);
      if (meta !== undefined) {
        promptMatched = true;
        if (nonEmpty(meta.provider) !== undefined) {
          promptProvider = meta.provider;
        }
        if (nonEmpty(meta.providerLabel) !== undefined) {
          promptProviderLabel = meta.providerLabel;
        }
        if (meta.issueId !== undefined) {
          promptIssueId = meta.issueId;
        }
        if (meta.identifier !== undefined) {
          promptIdentifier = meta.identifier;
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
        const cmdRepo = extractRepoFromText(event.command, activeParsers);
        if (cmdRepo !== undefined) {
          actionTargetRepo = cmdRepo;
        }
      }
      if (event.targetPath !== undefined) {
        const pathRepo = extractRepoFromText(
          event.targetPath.replace(/\\/gu, '/'),
          activeParsers,
        );
        if (pathRepo !== undefined) {
          actionTargetRepo = pathRepo;
        }
      }
    }
  }

  if (existing === undefined && pathInfo === undefined && !promptMatched) {
    return undefined;
  }

  const provider =
    nonEmpty(existing?.provider) ?? nonEmpty(promptProvider) ?? nonEmpty(pathInfo?.provider);
  const matchedParser = getExternalTaskProviderById(provider, activeParsers);
  const providerLabel =
    nonEmpty(existing?.providerLabel) ??
    nonEmpty(promptProviderLabel) ??
    nonEmpty(pathInfo?.providerLabel) ??
    nonEmpty(matchedParser?.providerLabel);
  const workspaceId = nonEmpty(existing?.workspaceId) ?? pathInfo?.workspaceId;
  const workspaceSlug = nonEmpty(existing?.workspaceSlug);
  const taskShortId = nonEmpty(existing?.taskShortId) ?? pathInfo?.taskShortId;
  const issueId = nonEmpty(existing?.issueId) ?? promptIssueId ?? '';
  const identifier = nonEmpty(existing?.identifier) ?? promptIdentifier ?? fallbackIdentifier;
  const title = nonEmpty(existing?.title);
  const status = nonEmpty(existing?.status);
  const statusCategory = nonEmpty(existing?.statusCategory);
  const assignee = nonEmpty(existing?.assignee);
  const triggerKind = latestTriggerKind ?? existing?.triggerKind;
  const triggerSummary = latestTriggerSummary ?? nonEmpty(existing?.triggerSummary);
  const subRepo = isValidRepoSegment(pathInfo?.subRepo, activeParsers)
    ? pathInfo.subRepo
    : undefined;
  const existingTargetRepo = isValidRepoSegment(existing?.targetRepo, activeParsers)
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
    ...(provider === undefined ? {} : { provider }),
    ...(providerLabel === undefined ? {} : { providerLabel }),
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

function collectIdentityAliasSet(input: ResolveExternalTaskOwnershipInput): Set<string> {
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
 * 纯领域算法：基于责任人、发起人、指派人、创建者与本地身份别名推导外部任务归属。
 */
export function resolveExternalTaskOwnership(
  input: ResolveExternalTaskOwnershipInput,
): ExternalTaskOwnershipResolution {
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
 * 纯领域算法：聚合工作区级外部任务归属与负责人展示名。
 */
export function resolveWorkspaceOwnership(
  input: ResolveWorkspaceOwnershipInput,
): WorkspaceOwnershipResolution {
  if (!input.isExternalTaskWorkspace || input.hasInteractiveWave) {
    return { ownership: 'mine' };
  }

  const ownerName =
    nonEmpty(input.externalTaskRequirement?.ownerName) ??
    nonEmpty(input.waveTasks.find((task) => nonEmpty(task?.ownerName) !== undefined)?.ownerName);

  const isMine =
    input.externalTaskRequirement?.ownership === 'mine' ||
    input.waveTasks.some((task) => task?.ownership === 'mine');
  if (isMine) {
    return {
      ownership: 'mine',
      ...(ownerName === undefined ? {} : { ownerName }),
    };
  }

  const isOthers =
    input.externalTaskRequirement?.ownership === 'others' ||
    input.waveTasks.some((task) => task?.ownership === 'others');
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
