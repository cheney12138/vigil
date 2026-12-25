import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveExternalTaskOwnership } from '../../domain/external-task.js';
import { classifyExternalTaskTerminalStatus } from '../../domain/lifecycle-fsm.js';
import type {
  ExternalTaskContext,
  ExternalTaskNode,
  ExternalTaskOwnership,
} from '../../domain/types.js';
import type { ExternalTaskLookupInput, ExternalTaskResolverPort } from '../../ports/live.js';
import { parseMulticaWorkdirPath } from './provider.js';

const DEFAULT_CLI_TIMEOUT_MS = 8000;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const WORKSPACE_LIST_TTL_MS = 10 * 60 * 1000;
const IDENTITY_TTL_MS = 30 * 60 * 1000;
const ISSUE_ACTIVE_TTL_MS = 90 * 1000;
const ISSUE_DONE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_TTL_MS = 15 * 1000;
const DEGRADED_CONTEXT_TTL_MS = 10 * 1000;
const ERROR_LOG_COOLDOWN_MS = 60 * 1000;
const MAX_PARENT_DEPTH = 4;
const MAX_TREE_OWNERSHIP_NODES = 20;

const ISSUE_CONTEXT_ID_RE = /\*\*Issue ID:\*\*\s*([0-9a-fA-F-]{8,})/iu;
const ISSUE_CONTEXT_FALLBACK_RE = /^Issue ID:\s*([0-9a-fA-F-]{8,})/imu;
const AUTH_STATUS_USER_PAREN_RE = /User:\s*(.+?)\s*\(([^)]+)\)/iu;
const AUTH_STATUS_USER_LINE_RE = /^\s*User\s*:\s*(.+)$/imu;
const AUTH_STATUS_EMAIL_LINE_RE = /^\s*Email\s*:\s*(.+)$/imu;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export type MulticaCliExecutor = (args: readonly string[], timeoutMs: number) => Promise<string>;

export interface MulticaIssueResolverOptions {
  /** Multica config JSON 路径，默认 `~/.multica/config.json`。 */
  readonly configPath?: string;
  /** 可选自定义 CLI 执行器（方便测试注入）。 */
  readonly execCli?: MulticaCliExecutor;
  /** 单次 CLI 调用超时（毫秒），默认 3500。 */
  readonly timeoutMs?: number;
  /** CLI 并发上限，默认 2。 */
  readonly maxConcurrency?: number;
  /** 时钟注入（默认 Date.now）。 */
  readonly now?: () => number;
  /** 可选低频 CLI 错误/超时诊断回调（按命令前缀 60s 节流，不影响降级返回 undefined）。 */
  readonly onError?: (info: {
    readonly args: readonly string[];
    readonly error: unknown;
    readonly durationMs: number;
    readonly isTimeout: boolean;
  }) => void;
}

interface MulticaConfigSnapshot {
  readonly mtimeMs: number;
  readonly appUrl?: string;
  readonly workspaceId?: string;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

interface ParsedIssueRecord {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly status?: string;
  readonly statusCategory?: string;
  readonly parentIssueId?: string;
  readonly workspaceId?: string;
  readonly assignee?: string;
  readonly responsibleUserId?: string;
  readonly initiatorUserId?: string;
  readonly assigneeType?: string;
  readonly assigneeId?: string;
  readonly creatorType?: string;
  readonly creatorId?: string;
  readonly labels?: readonly string[];
}

interface AuthIdentity {
  readonly name?: string;
  readonly email?: string;
}

interface WorkspaceMemberInfo {
  readonly name?: string;
  readonly email?: string;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as JsonObject;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractAssignee(raw: unknown): string | undefined {
  const direct = asString(raw);
  if (direct !== undefined) {
    return direct;
  }
  const obj = asObject(raw);
  if (obj === undefined) {
    return undefined;
  }
  return (
    asString(obj['name']) ??
    asString(obj['display_name']) ??
    asString(obj['displayName']) ??
    asString(obj['username']) ??
    asString(obj['email'])
  );
}

function isCompletedIssue(status?: string, statusCategory?: string): boolean {
  return classifyExternalTaskTerminalStatus(status, statusCategory) !== undefined;
}

function isCliTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const errObj = error as { killed?: unknown; code?: unknown; message?: unknown };
  if (errObj.killed === true || errObj.code === 'ETIMEDOUT') {
    return true;
  }
  return typeof errObj.message === 'string' && /timed?\s*out/iu.test(errObj.message);
}

function parseIssueObject(raw: unknown): ParsedIssueRecord | undefined {
  const obj = asObject(raw);
  if (obj === undefined) {
    return undefined;
  }
  const id = asString(obj['id']);
  if (id === undefined) {
    return undefined;
  }
  const identifier = asString(obj['identifier']) ?? '';
  const title = asString(obj['title']) ?? '';
  const status = asString(obj['status']);
  const statusCategory = asString(obj['status_category']) ?? asString(obj['statusCategory']);
  const parentIssueId = asString(obj['parent_issue_id']) ?? asString(obj['parentIssueId']);
  const workspaceId = asString(obj['workspace_id']) ?? asString(obj['workspaceId']);
  const assignee =
    extractAssignee(obj['assignee']) ??
    asString(obj['assignee_name']) ??
    asString(obj['assigneeName']);
  const responsibleParty =
    asObject(obj['responsible_party']) ?? asObject(obj['responsibleParty']);
  const responsibleUserId =
    asString(responsibleParty?.['user_id']) ?? asString(responsibleParty?.['userId']);
  const initiatorUserId =
    asString(obj['initiator_user_id']) ?? asString(obj['initiatorUserId']);
  const assigneeType = asString(obj['assignee_type']) ?? asString(obj['assigneeType']);
  const assigneeId = asString(obj['assignee_id']) ?? asString(obj['assigneeId']);
  const creatorType = asString(obj['creator_type']) ?? asString(obj['creatorType']);
  const creatorId = asString(obj['creator_id']) ?? asString(obj['creatorId']);
  const labels: string[] = [];
  if (Array.isArray(obj['labels'])) {
    for (const item of obj['labels']) {
      const label = asString(item) ?? asString(asObject(item)?.['name']);
      if (label !== undefined) {
        labels.push(label);
      }
    }
  }

  return {
    id,
    identifier,
    title,
    ...(status === undefined ? {} : { status }),
    ...(statusCategory === undefined ? {} : { statusCategory }),
    ...(parentIssueId === undefined ? {} : { parentIssueId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(responsibleUserId === undefined ? {} : { responsibleUserId }),
    ...(initiatorUserId === undefined ? {} : { initiatorUserId }),
    ...(assigneeType === undefined ? {} : { assigneeType }),
    ...(assigneeId === undefined ? {} : { assigneeId }),
    ...(creatorType === undefined ? {} : { creatorType }),
    ...(creatorId === undefined ? {} : { creatorId }),
    ...(labels.length === 0 ? {} : { labels }),
  };
}

function parseAuthStatusOutput(stdout: string): AuthIdentity | null {
  const parenMatch = AUTH_STATUS_USER_PAREN_RE.exec(stdout);
  if (parenMatch !== null) {
    const rawFirst = asString(parenMatch[1]);
    const rawSecond = asString(parenMatch[2]);
    const email =
      rawSecond !== undefined && SIMPLE_EMAIL_RE.test(rawSecond)
        ? rawSecond
        : rawFirst !== undefined && SIMPLE_EMAIL_RE.test(rawFirst)
          ? rawFirst
          : rawSecond;
    const name = rawFirst !== undefined && rawFirst !== email ? rawFirst : undefined;
    if (name !== undefined || email !== undefined) {
      return {
        ...(name === undefined ? {} : { name }),
        ...(email === undefined ? {} : { email }),
      };
    }
  }

  const userLine = asString(AUTH_STATUS_USER_LINE_RE.exec(stdout)?.[1]);
  const emailLine = asString(AUTH_STATUS_EMAIL_LINE_RE.exec(stdout)?.[1]);
  let name: string | undefined;
  let email = emailLine;
  if (userLine !== undefined) {
    if (SIMPLE_EMAIL_RE.test(userLine)) {
      email ??= userLine;
    } else {
      name = userLine;
    }
  }
  if (name === undefined && email === undefined) {
    return null;
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(email === undefined ? {} : { email }),
  };
}

function parseWorkspaceMembersPayload(parsedJson: unknown): Map<string, WorkspaceMemberInfo> {
  const byUserId = new Map<string, WorkspaceMemberInfo>();
  let items: readonly unknown[] = [];
  if (Array.isArray(parsedJson)) {
    items = parsedJson;
  } else {
    const obj = asObject(parsedJson);
    if (obj !== undefined) {
      const nested = obj['members'] ?? obj['items'] ?? obj['data'] ?? obj['users'];
      if (Array.isArray(nested)) {
        items = nested;
      }
    }
  }
  for (const item of items) {
    const obj = asObject(item);
    if (obj === undefined) continue;
    const userObj = asObject(obj['user']);
    const userId =
      asString(obj['user_id']) ??
      asString(obj['userId']) ??
      asString(obj['id']) ??
      asString(userObj?.['id']);
    if (userId === undefined) continue;
    const name =
      asString(obj['name']) ??
      asString(obj['display_name']) ??
      asString(obj['displayName']) ??
      asString(userObj?.['name']) ??
      asString(userObj?.['display_name']) ??
      asString(userObj?.['displayName']);
    const email = asString(obj['email']) ?? asString(userObj?.['email']);
    byUserId.set(userId, {
      ...(name === undefined ? {} : { name }),
      ...(email === undefined ? {} : { email }),
    });
  }
  return byUserId;
}

function matchCurrentUserId(
  auth: AuthIdentity | null,
  members: Map<string, WorkspaceMemberInfo> | null,
): string | undefined {
  if (auth === null || members === null || members.size === 0) {
    return undefined;
  }
  const targetEmail = auth.email?.trim().toLowerCase();
  if (targetEmail !== undefined && targetEmail.length > 0) {
    for (const [userId, info] of members) {
      if (info.email?.trim().toLowerCase() === targetEmail) {
        return userId;
      }
    }
  }
  const targetName = auth.name?.trim().toLowerCase();
  if (targetName !== undefined && targetName.length > 0) {
    for (const [userId, info] of members) {
      if (info.name?.trim().toLowerCase() === targetName) {
        return userId;
      }
    }
  }
  return undefined;
}

function hasIssueRecordOwnershipSignals(record: ParsedIssueRecord): boolean {
  return (
    record.responsibleUserId !== undefined ||
    record.initiatorUserId !== undefined ||
    record.assigneeType !== undefined ||
    record.assigneeId !== undefined ||
    record.creatorType !== undefined ||
    record.creatorId !== undefined ||
    (record.labels !== undefined && record.labels.length > 0)
  );
}

function hasOwnershipResolutionSignals(
  currentIssue: ParsedIssueRecord,
  rootIssue: ParsedIssueRecord,
  identityAliases?: readonly string[],
): boolean {
  if (identityAliases !== undefined && identityAliases.length > 0) {
    return true;
  }
  return (
    hasIssueRecordOwnershipSignals(currentIssue) ||
    rootIssue.responsibleUserId !== undefined ||
    rootIssue.initiatorUserId !== undefined
  );
}

interface OwnershipResolutionContext {
  readonly currentUserId?: string;
  readonly authIdentity: AuthIdentity | null;
  readonly membersByUserId: Map<string, WorkspaceMemberInfo> | null;
  readonly identityAliases?: readonly string[];
}

interface ResolvedOwnershipFields {
  readonly ownership: ExternalTaskOwnership;
  readonly ownerUserId?: string;
  readonly ownerName?: string;
}

function resolveRecordOwnershipFields(
  record: ParsedIssueRecord,
  ctx: OwnershipResolutionContext,
  fallbacks?: {
    readonly responsibleUserId?: string;
    readonly initiatorUserId?: string;
  },
): ResolvedOwnershipFields {
  const responsibleUserId = record.responsibleUserId ?? fallbacks?.responsibleUserId;
  const initiatorUserId = record.initiatorUserId ?? fallbacks?.initiatorUserId;
  const resolved = resolveExternalTaskOwnership({
    ...(ctx.currentUserId === undefined ? {} : { currentUserId: ctx.currentUserId }),
    ...(ctx.authIdentity?.email === undefined ? {} : { currentUserEmail: ctx.authIdentity.email }),
    ...(ctx.authIdentity?.name === undefined ? {} : { currentUserName: ctx.authIdentity.name }),
    ...(responsibleUserId === undefined ? {} : { responsibleUserId }),
    ...(initiatorUserId === undefined ? {} : { initiatorUserId }),
    ...(record.assigneeType === undefined ? {} : { assigneeType: record.assigneeType }),
    ...(record.assigneeId === undefined ? {} : { assigneeId: record.assigneeId }),
    ...(record.assignee === undefined ? {} : { assigneeName: record.assignee }),
    ...(record.creatorType === undefined ? {} : { creatorType: record.creatorType }),
    ...(record.creatorId === undefined ? {} : { creatorId: record.creatorId }),
    ...(record.labels === undefined ? {} : { labels: record.labels }),
    ...(ctx.identityAliases === undefined ? {} : { identityAliases: ctx.identityAliases }),
  });

  const ownerMember =
    resolved.ownerUserId !== undefined
      ? ctx.membersByUserId?.get(resolved.ownerUserId)
      : undefined;
  const ownerName =
    asString(ownerMember?.name) ??
    asString(ownerMember?.email) ??
    (resolved.ownerUserId !== undefined && resolved.ownerUserId === record.assigneeId
      ? record.assignee
      : resolved.ownership === 'mine'
        ? (ctx.authIdentity?.name ?? record.assignee)
        : undefined);

  return {
    ownership: resolved.ownership,
    ...(resolved.ownerUserId === undefined ? {} : { ownerUserId: resolved.ownerUserId }),
    ...(ownerName === undefined ? {} : { ownerName }),
  };
}

function parseIssuePayload(parsedJson: unknown): ParsedIssueRecord | undefined {
  const direct = parseIssueObject(parsedJson);
  if (direct !== undefined) {
    return direct;
  }
  const obj = asObject(parsedJson);
  if (obj === undefined) {
    return undefined;
  }
  return parseIssueObject(obj['issue']) ?? parseIssueObject(obj['data']);
}

function parseWorkspaceListPayload(parsedJson: unknown): Map<string, string> {
  const map = new Map<string, string>();
  let items: readonly unknown[] = [];
  if (Array.isArray(parsedJson)) {
    items = parsedJson;
  } else {
    const obj = asObject(parsedJson);
    if (obj !== undefined) {
      const nested = obj['workspaces'] ?? obj['items'] ?? obj['data'];
      if (Array.isArray(nested)) {
        items = nested;
      }
    }
  }
  for (const item of items) {
    const obj = asObject(item);
    if (obj === undefined) continue;
    const id = asString(obj['id']);
    const slug = asString(obj['slug']);
    if (id !== undefined && slug !== undefined) {
      map.set(id, slug);
    }
  }
  return map;
}

function sortIssueTree(nodes: readonly ExternalTaskNode[]): ExternalTaskNode[] {
  return [...nodes].sort(
    (left, right) =>
      left.depth - right.depth ||
      left.identifier.localeCompare(right.identifier, undefined, { numeric: true }) ||
      left.id.localeCompare(right.id),
  );
}

function parseIssueTreePayload(
  parsedJson: unknown,
  rootIssue: ParsedIssueRecord,
): readonly ExternalTaskNode[] {
  const byId = new Map<string, ExternalTaskNode>();
  const flatCandidates: { record: ParsedIssueRecord; depth?: number }[] = [];

  const collectNested = (rawNode: unknown, depth: number, visited: Set<string>): void => {
    const obj = asObject(rawNode);
    if (obj === undefined) return;
    const record = parseIssueObject(obj);
    if (record === undefined || visited.has(record.id)) return;
    visited.add(record.id);

    const explicitDepth = asFiniteNumber(obj['depth']);
    const nodeDepth = explicitDepth !== undefined && explicitDepth >= 0 ? Math.floor(explicitDepth) : depth;
    byId.set(record.id, {
      id: record.id,
      identifier: record.identifier,
      title: record.title,
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(record.statusCategory === undefined ? {} : { statusCategory: record.statusCategory }),
      ...(record.parentIssueId === undefined ? {} : { parentIssueId: record.parentIssueId }),
      ...(record.assignee === undefined ? {} : { assignee: record.assignee }),
      depth: nodeDepth,
    });

    const children = obj['children'];
    if (Array.isArray(children)) {
      for (const child of children) {
        collectNested(child, nodeDepth + 1, visited);
      }
    }
  };

  const addFlatList = (list: readonly unknown[]): void => {
    for (const entry of list) {
      const obj = asObject(entry);
      if (obj === undefined) continue;
      if (Array.isArray(obj['children']) && obj['children'].length > 0) {
        const record = parseIssueObject(obj);
        const startDepth =
          record?.id === rootIssue.id
            ? 0
            : (asFiniteNumber(obj['depth']) ?? (record?.parentIssueId === rootIssue.id ? 1 : 0));
        collectNested(obj, startDepth, new Set<string>());
        continue;
      }
      const record = parseIssueObject(obj);
      if (record === undefined) continue;
      const depth = asFiniteNumber(obj['depth']);
      flatCandidates.push({
        record,
        ...(depth !== undefined && depth >= 0 ? { depth: Math.floor(depth) } : {}),
      });
    }
  };

  if (Array.isArray(parsedJson)) {
    addFlatList(parsedJson);
  } else {
    const obj = asObject(parsedJson);
    if (obj !== undefined) {
      const rootObj = obj['root'] ?? obj['tree'] ?? obj['issue'];
      if (rootObj !== undefined) {
        collectNested(rootObj, 0, new Set<string>());
      }
      const issuesList = obj['issues'] ?? obj['items'] ?? obj['nodes'] ?? obj['data'];
      if (Array.isArray(issuesList)) {
        addFlatList(issuesList);
      } else if (rootObj === undefined && parseIssueObject(obj) !== undefined) {
        collectNested(obj, 0, new Set<string>());
      }
    }
  }

  if (flatCandidates.length > 0) {
    const flatById = new Map<string, { record: ParsedIssueRecord; depth?: number }>();
    for (const candidate of flatCandidates) {
      flatById.set(candidate.record.id, candidate);
    }

    const computedDepths = new Map<string, number>();
    const computeDepth = (id: string, stack: Set<string>): number => {
      const cached = computedDepths.get(id);
      if (cached !== undefined) return cached;
      if (id === rootIssue.id) {
        computedDepths.set(id, 0);
        return 0;
      }
      const item = flatById.get(id);
      if (item === undefined) {
        return 0;
      }
      if (item.depth !== undefined) {
        computedDepths.set(id, item.depth);
        return item.depth;
      }
      const parentId = item.record.parentIssueId;
      if (parentId === undefined) {
        computedDepths.set(id, 0);
        return 0;
      }
      if (parentId === rootIssue.id) {
        computedDepths.set(id, 1);
        return 1;
      }
      if (stack.has(id) || stack.size >= 16) {
        return 1;
      }
      stack.add(id);
      const parentItem = flatById.get(parentId);
      const depth = parentItem !== undefined ? computeDepth(parentId, stack) + 1 : 1;
      stack.delete(id);
      computedDepths.set(id, depth);
      return depth;
    };

    for (const candidate of flatCandidates) {
      if (byId.has(candidate.record.id)) continue;
      const depth = computeDepth(candidate.record.id, new Set<string>());
      byId.set(candidate.record.id, {
        id: candidate.record.id,
        identifier: candidate.record.identifier,
        title: candidate.record.title,
        ...(candidate.record.status === undefined ? {} : { status: candidate.record.status }),
        ...(candidate.record.statusCategory === undefined
          ? {}
          : { statusCategory: candidate.record.statusCategory }),
        ...(candidate.record.parentIssueId === undefined
          ? {}
          : { parentIssueId: candidate.record.parentIssueId }),
        ...(candidate.record.assignee === undefined ? {} : { assignee: candidate.record.assignee }),
        depth,
      });
    }
  }

  if (!byId.has(rootIssue.id)) {
    byId.set(rootIssue.id, {
      id: rootIssue.id,
      identifier: rootIssue.identifier,
      title: rootIssue.title,
      ...(rootIssue.status === undefined ? {} : { status: rootIssue.status }),
      ...(rootIssue.statusCategory === undefined
        ? {}
        : { statusCategory: rootIssue.statusCategory }),
      ...(rootIssue.parentIssueId === undefined
        ? {}
        : { parentIssueId: rootIssue.parentIssueId }),
      ...(rootIssue.assignee === undefined ? {} : { assignee: rootIssue.assignee }),
      depth: 0,
    });
  }

  return sortIssueTree([...byId.values()]);
}

function defaultExecCli(args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'multica',
      [...args],
      { timeout: timeoutMs, maxBuffer: DEFAULT_MAX_BUFFER_BYTES },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stdout.trim().length > 0 ? stdout : stderr);
      },
    );
  });
}

/**
 * 只读 Multica Issue & 需求树解析适配器（实现 ExternalTaskResolverPort）。
 *
 * - 严禁写入任何外部状态或泄露 ~/.multica/config.json 中的 token；
 * - 所有本地文件缺失、CLI 未安装、超时或解析失败均优雅降级返回 undefined。
 */
export class MulticaIssueResolver implements ExternalTaskResolverPort {
  readonly provider = 'multica';
  readonly providerLabel = 'Multica';

  private readonly configPath: string;
  private readonly execCli: MulticaCliExecutor;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly now: () => number;
  private readonly onError: MulticaIssueResolverOptions['onError'];
  private readonly lastErrorLoggedAt = new Map<string, number>();

  private configCache: MulticaConfigSnapshot | undefined;
  private workspaceListCache: CacheEntry<Map<string, string> | null> | undefined;
  private workspaceListLastGood: Map<string, string> | undefined;
  private workspaceListInFlight: Promise<Map<string, string> | null> | undefined;

  private authIdentityCache: CacheEntry<AuthIdentity | null> | undefined;
  private authIdentityLastGood: AuthIdentity | undefined;
  private authIdentityInFlight: Promise<AuthIdentity | null> | undefined;

  private readonly workspaceMembersCache = new Map<
    string,
    CacheEntry<Map<string, WorkspaceMemberInfo> | null>
  >();
  private readonly workspaceMembersLastGood = new Map<
    string,
    Map<string, WorkspaceMemberInfo>
  >();
  private readonly workspaceMembersInFlight = new Map<
    string,
    Promise<Map<string, WorkspaceMemberInfo> | null>
  >();

  private readonly issueCache = new Map<string, CacheEntry<ParsedIssueRecord | null>>();
  private readonly issueLastGood = new Map<string, ParsedIssueRecord>();
  private readonly issueInFlight = new Map<string, Promise<ParsedIssueRecord | null>>();

  private readonly treeCache = new Map<string, CacheEntry<readonly ExternalTaskNode[] | null>>();
  private readonly treeLastGood = new Map<string, readonly ExternalTaskNode[]>();
  private readonly treeInFlight = new Map<string, Promise<readonly ExternalTaskNode[] | null>>();

  private readonly contextCache = new Map<string, CacheEntry<ExternalTaskContext | null>>();
  private readonly contextInFlight = new Map<string, Promise<ExternalTaskContext | undefined>>();

  private activeCliCount = 0;
  private readonly waitQueue: (() => void)[] = [];

  constructor(options?: MulticaIssueResolverOptions) {
    this.configPath =
      options?.configPath ?? path.join(os.homedir(), '.multica', 'config.json');
    this.execCli = options?.execCli ?? defaultExecCli;
    this.timeoutMs =
      options?.timeoutMs !== undefined && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_CLI_TIMEOUT_MS;
    this.maxConcurrency =
      options?.maxConcurrency !== undefined && options.maxConcurrency > 0
        ? Math.floor(options.maxConcurrency)
        : DEFAULT_MAX_CONCURRENCY;
    this.now = options?.now ?? (() => Date.now());
    this.onError = options?.onError;
  }

  canResolve(input: ExternalTaskLookupInput): boolean {
    if (input.provider !== undefined && input.provider.trim().toLowerCase() !== 'multica') {
      return false;
    }
    return (
      parseMulticaWorkdirPath(input.cwd) !== undefined ||
      input.provider?.trim().toLowerCase() === 'multica' ||
      (Boolean(input.issueId?.trim()) && input.provider === undefined)
    );
  }

  async resolveTaskContext(
    input: ExternalTaskLookupInput,
  ): Promise<ExternalTaskContext | undefined> {
    if (input.provider !== undefined && input.provider.trim().toLowerCase() !== 'multica') {
      return undefined;
    }
    try {
      const pathInfo = parseMulticaWorkdirPath(input.cwd);
      const localMeta = await this.readLocalFallbacks(input.cwd, pathInfo?.subRepo !== undefined);
      const config = await this.readConfig();

      const issueId =
        asString(input.issueId) ?? localMeta.issueId;
      if (issueId === undefined) {
        return undefined;
      }

      const workspaceId =
        asString(input.workspaceId) ??
        pathInfo?.workspaceId ??
        localMeta.workspaceId ??
        config.workspaceId;
      const taskShortId = asString(input.taskShortId) ?? pathInfo?.taskShortId;
      const identityAliases = input.identityAliases
        ?.map((alias) => asString(alias))
        .filter((alias): alias is string => alias !== undefined);
      const aliasSuffix =
        identityAliases !== undefined && identityAliases.length > 0
          ? `::${identityAliases.join(',')}`
          : '';
      const cacheKey = `${workspaceId ?? ''}::${issueId}${aliasSuffix}`;

      const cached = this.getCached(this.contextCache, cacheKey);
      if (cached !== undefined) {
        if (cached.value === null) {
          return undefined;
        }
        return this.withCallerHints(cached.value, taskShortId, pathInfo?.subRepo);
      }

      const existingInFlight = this.contextInFlight.get(cacheKey);
      if (existingInFlight !== undefined) {
        const result = await existingInFlight;
        return result === undefined
          ? undefined
          : this.withCallerHints(result, taskShortId, pathInfo?.subRepo);
      }

      const task = this.resolveRemoteContext(
        issueId,
        workspaceId,
        taskShortId,
        pathInfo?.subRepo,
        config.appUrl,
        cacheKey,
        identityAliases,
      ).finally(() => {
        this.contextInFlight.delete(cacheKey);
      });
      this.contextInFlight.set(cacheKey, task);
      return await task;
    } catch {
      return undefined;
    }
  }

  async resolveIssueContext(
    input: ExternalTaskLookupInput,
  ): Promise<ExternalTaskContext | undefined> {
    return this.resolveTaskContext(input);
  }

  private withCallerHints(
    ctx: ExternalTaskContext,
    taskShortId: string | undefined,
    subRepo: string | undefined,
  ): ExternalTaskContext {
    const nextTaskShortId = ctx.taskShortId ?? taskShortId;
    const nextTargetRepo = ctx.targetRepo ?? subRepo;
    if (nextTaskShortId === ctx.taskShortId && nextTargetRepo === ctx.targetRepo) {
      return ctx;
    }
    return {
      ...ctx,
      ...(nextTaskShortId === undefined ? {} : { taskShortId: nextTaskShortId }),
      ...(nextTargetRepo === undefined ? {} : { targetRepo: nextTargetRepo }),
    };
  }

  private async resolveRemoteContext(
    issueId: string,
    workspaceId: string | undefined,
    taskShortId: string | undefined,
    subRepo: string | undefined,
    appUrl: string | undefined,
    cacheKey: string,
    identityAliases?: readonly string[],
  ): Promise<ExternalTaskContext | undefined> {
    const [workspaceSlugs, currentIssue] = await Promise.all([
      this.getWorkspaceSlugMap(),
      this.getIssue(issueId, workspaceId),
    ]);

    if (currentIssue === null) {
      this.setCached(this.contextCache, cacheKey, null, NEGATIVE_TTL_MS);
      return undefined;
    }

    const effectiveWorkspaceId = workspaceId ?? currentIssue.workspaceId;
    const workspaceSlug =
      effectiveWorkspaceId === undefined
        ? undefined
        : workspaceSlugs?.get(effectiveWorkspaceId);

    // 沿 parent_issue_id 向上最多追溯 4 层定位根需求 Issue（Depth 0）
    let rootIssue = currentIssue;
    const visited = new Set<string>([currentIssue.id]);
    const knownIssues = new Map<string, ParsedIssueRecord>([[currentIssue.id, currentIssue]]);
    for (let step = 0; step < MAX_PARENT_DEPTH; step += 1) {
      const parentId = rootIssue.parentIssueId;
      if (parentId === undefined || visited.has(parentId)) {
        break;
      }
      visited.add(parentId);
      const parent = await this.getIssue(parentId, effectiveWorkspaceId);
      if (parent === null) {
        break;
      }
      knownIssues.set(parent.id, parent);
      rootIssue = parent;
    }

    const rawIssueTree = await this.getIssueTree(rootIssue, effectiveWorkspaceId);
    let issueTree = rawIssueTree;

    let ownershipFields: {
      readonly ownership?: ExternalTaskContext['ownership'];
      readonly ownerUserId?: string;
      readonly ownerName?: string;
    } = {};
    const hasOwnershipSignals = hasOwnershipResolutionSignals(
      currentIssue,
      rootIssue,
      identityAliases,
    );
    if (hasOwnershipSignals) {
      const [authIdentity, membersByUserId] = await Promise.all([
        this.getCurrentAuthIdentity(),
        effectiveWorkspaceId !== undefined
          ? this.getWorkspaceMembers(effectiveWorkspaceId)
          : Promise.resolve(null),
      ]);
      const currentUserId = matchCurrentUserId(authIdentity, membersByUserId);
      const ownershipCtx: OwnershipResolutionContext = {
        ...(currentUserId === undefined ? {} : { currentUserId }),
        authIdentity,
        membersByUserId,
        ...(identityAliases === undefined ? {} : { identityAliases }),
      };
      ownershipFields = resolveRecordOwnershipFields(currentIssue, ownershipCtx, {
        ...(rootIssue.responsibleUserId === undefined
          ? {}
          : { responsibleUserId: rootIssue.responsibleUserId }),
        ...(rootIssue.initiatorUserId === undefined
          ? {}
          : { initiatorUserId: rootIssue.initiatorUserId }),
      });
      issueTree = await this.enrichIssueTreeOwnership(
        rawIssueTree,
        knownIssues,
        effectiveWorkspaceId,
        ownershipCtx,
      );
    }

    const baseAppUrl = appUrl?.replace(/\/+$/u, '');
    const canBuildUrls =
      baseAppUrl !== undefined && baseAppUrl.length > 0 && workspaceSlug !== undefined;
    const issueUrl = canBuildUrls
      ? `${baseAppUrl}/${workspaceSlug}/issues/${currentIssue.id}`
      : undefined;
    const rootIssueUrl = canBuildUrls
      ? `${baseAppUrl}/${workspaceSlug}/issues/${rootIssue.id}`
      : undefined;

    const context: ExternalTaskContext = {
      provider: 'multica',
      providerLabel: 'Multica',
      ...(effectiveWorkspaceId === undefined ? {} : { workspaceId: effectiveWorkspaceId }),
      ...(workspaceSlug === undefined ? {} : { workspaceSlug }),
      ...(taskShortId === undefined ? {} : { taskShortId }),
      issueId: currentIssue.id,
      ...(currentIssue.identifier.length === 0 ? {} : { identifier: currentIssue.identifier }),
      ...(currentIssue.title.length === 0 ? {} : { title: currentIssue.title }),
      ...(currentIssue.status === undefined ? {} : { status: currentIssue.status }),
      ...(currentIssue.statusCategory === undefined
        ? {}
        : { statusCategory: currentIssue.statusCategory }),
      ...(currentIssue.assignee === undefined ? {} : { assignee: currentIssue.assignee }),
      ...ownershipFields,
      ...(subRepo === undefined ? {} : { targetRepo: subRepo }),
      ...(issueUrl === undefined ? {} : { issueUrl }),
      rootIssueId: rootIssue.id,
      ...(rootIssue.identifier.length === 0 ? {} : { rootIdentifier: rootIssue.identifier }),
      ...(rootIssue.title.length === 0 ? {} : { rootTitle: rootIssue.title }),
      ...(rootIssueUrl === undefined ? {} : { rootIssueUrl }),
      ...(issueTree === null || issueTree.length === 0 ? {} : { issueTree }),
    };

    const parentClimbIncomplete =
      currentIssue.parentIssueId !== undefined && rootIssue.id === currentIssue.id;
    const ownershipDegraded = hasOwnershipSignals && context.ownership === 'unknown';
    const ttl =
      parentClimbIncomplete || ownershipDegraded
        ? DEGRADED_CONTEXT_TTL_MS
        : isCompletedIssue(currentIssue.status, currentIssue.statusCategory)
          ? ISSUE_DONE_TTL_MS
          : ISSUE_ACTIVE_TTL_MS;
    this.setCached(this.contextCache, cacheKey, context, ttl);
    return context;
  }

  private async enrichIssueTreeOwnership(
    issueTree: readonly ExternalTaskNode[] | null,
    knownIssues: ReadonlyMap<string, ParsedIssueRecord>,
    effectiveWorkspaceId: string | undefined,
    ctx: OwnershipResolutionContext,
  ): Promise<readonly ExternalTaskNode[] | null> {
    if (issueTree === null || issueTree.length === 0) {
      return issueTree;
    }
    const hasIdentityContext =
      ctx.authIdentity !== null ||
      (ctx.membersByUserId !== null && ctx.membersByUserId.size > 0) ||
      (ctx.identityAliases !== undefined && ctx.identityAliases.length > 0);
    const limit = Math.min(issueTree.length, MAX_TREE_OWNERSHIP_NODES);
    const enrichedHead = await Promise.all(
      issueTree.slice(0, limit).map(async (node) => {
        let record = knownIssues.get(node.id);
        if (record === undefined) {
          if (!hasIdentityContext) {
            return node;
          }
          const fetched = await this.getIssue(node.id, effectiveWorkspaceId).catch(() => null);
          if (fetched === null) {
            return node;
          }
          record = fetched;
        }
        if (!hasIdentityContext && !hasIssueRecordOwnershipSignals(record)) {
          return node;
        }
        const fields = resolveRecordOwnershipFields(record, ctx);
        return {
          ...node,
          ...fields,
        };
      }),
    );
    if (issueTree.length <= limit) {
      return enrichedHead;
    }
    return [...enrichedHead, ...issueTree.slice(limit)];
  }

  private async readLocalFallbacks(
    cwd: string,
    hasSubRepo: boolean,
  ): Promise<{ issueId?: string; workspaceId?: string }> {
    let issueId: string | undefined;
    let workspaceId: string | undefined;

    const cleanCwd = asString(cwd);
    if (cleanCwd === undefined) {
      return {};
    }

    const issueContextPaths = [path.join(cleanCwd, '.agent_context', 'issue_context.md')];
    if (hasSubRepo) {
      issueContextPaths.push(path.join(cleanCwd, '..', '.agent_context', 'issue_context.md'));
    }

    for (const filePath of issueContextPaths) {
      try {
        const content = await readFile(filePath, 'utf8');
        const match =
          ISSUE_CONTEXT_ID_RE.exec(content) ?? ISSUE_CONTEXT_FALLBACK_RE.exec(content);
        const found = asString(match?.[1]);
        if (found !== undefined) {
          issueId = found;
          break;
        }
      } catch {
        // 文件不存在或不可读：忽略
      }
    }

    const metaPaths = [path.join(cleanCwd, '..', '.gc_meta.json')];
    if (hasSubRepo) {
      metaPaths.push(path.join(cleanCwd, '..', '..', '.gc_meta.json'));
    }

    for (const metaPath of metaPaths) {
      try {
        const raw = await readFile(metaPath, 'utf8');
        const obj = asObject(JSON.parse(raw) as unknown);
        if (obj === undefined) continue;
        issueId ??= asString(obj['issue_id']) ?? asString(obj['issueId']);
        workspaceId ??= asString(obj['workspace_id']) ?? asString(obj['workspaceId']);
        if (issueId !== undefined && workspaceId !== undefined) {
          break;
        }
      } catch {
        // 文件不存在或 JSON 异常：忽略
      }
    }

    return {
      ...(issueId === undefined ? {} : { issueId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
    };
  }

  private async readConfig(): Promise<{ appUrl?: string; workspaceId?: string }> {
    try {
      const info = await stat(this.configPath);
      if (this.configCache !== undefined && this.configCache.mtimeMs === info.mtimeMs) {
        return {
          ...(this.configCache.appUrl === undefined ? {} : { appUrl: this.configCache.appUrl }),
          ...(this.configCache.workspaceId === undefined
            ? {}
            : { workspaceId: this.configCache.workspaceId }),
        };
      }
      const raw = await readFile(this.configPath, 'utf8');
      const obj = asObject(JSON.parse(raw) as unknown);
      // 严禁读取或保存 token 等敏感凭证
      const appUrl = obj === undefined ? undefined : asString(obj['app_url']);
      const workspaceId = obj === undefined ? undefined : asString(obj['workspace_id']);
      this.configCache = {
        mtimeMs: info.mtimeMs,
        ...(appUrl === undefined ? {} : { appUrl }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
      };
      return {
        ...(appUrl === undefined ? {} : { appUrl }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
      };
    } catch {
      return {};
    }
  }

  private async getWorkspaceSlugMap(): Promise<Map<string, string> | null> {
    const now = this.now();
    if (this.workspaceListCache !== undefined && now < this.workspaceListCache.expiresAt) {
      return this.workspaceListCache.value;
    }
    if (this.workspaceListInFlight !== undefined) {
      return await this.workspaceListInFlight;
    }

    const promise = (async (): Promise<Map<string, string> | null> => {
      try {
        const stdout = await this.runCli(['workspace', 'list', '--output', 'json']);
        const map = parseWorkspaceListPayload(JSON.parse(stdout) as unknown);
        if (map.size > 0) {
          this.workspaceListLastGood = map;
        }
        const effective = map.size > 0 ? map : (this.workspaceListLastGood ?? map);
        this.workspaceListCache = {
          value: effective,
          expiresAt: this.now() + WORKSPACE_LIST_TTL_MS,
        };
        return effective;
      } catch {
        if (this.workspaceListLastGood !== undefined) {
          this.workspaceListCache = {
            value: this.workspaceListLastGood,
            expiresAt: this.now() + DEGRADED_CONTEXT_TTL_MS,
          };
          return this.workspaceListLastGood;
        }
        this.workspaceListCache = {
          value: null,
          expiresAt: this.now() + NEGATIVE_TTL_MS,
        };
        return null;
      } finally {
        this.workspaceListInFlight = undefined;
      }
    })();

    this.workspaceListInFlight = promise;
    return await promise;
  }

  private async getCurrentAuthIdentity(): Promise<AuthIdentity | null> {
    const now = this.now();
    if (this.authIdentityCache !== undefined && now < this.authIdentityCache.expiresAt) {
      return this.authIdentityCache.value;
    }
    if (this.authIdentityInFlight !== undefined) {
      return await this.authIdentityInFlight;
    }

    const promise = (async (): Promise<AuthIdentity | null> => {
      try {
        const stdout = await this.runCli(['auth', 'status']);
        const parsed = parseAuthStatusOutput(stdout);
        if (parsed !== null) {
          this.authIdentityLastGood = parsed;
        }
        const effective = parsed ?? this.authIdentityLastGood ?? null;
        this.authIdentityCache = {
          value: effective,
          expiresAt:
            this.now() +
            (parsed !== null
              ? IDENTITY_TTL_MS
              : effective !== null
                ? DEGRADED_CONTEXT_TTL_MS
                : NEGATIVE_TTL_MS),
        };
        return effective;
      } catch {
        if (this.authIdentityLastGood !== undefined) {
          this.authIdentityCache = {
            value: this.authIdentityLastGood,
            expiresAt: this.now() + DEGRADED_CONTEXT_TTL_MS,
          };
          return this.authIdentityLastGood;
        }
        this.authIdentityCache = {
          value: null,
          expiresAt: this.now() + NEGATIVE_TTL_MS,
        };
        return null;
      } finally {
        this.authIdentityInFlight = undefined;
      }
    })();

    this.authIdentityInFlight = promise;
    return await promise;
  }

  private async getWorkspaceMembers(
    workspaceId: string,
  ): Promise<Map<string, WorkspaceMemberInfo> | null> {
    const cached = this.getCached(this.workspaceMembersCache, workspaceId);
    if (cached !== undefined) {
      return cached.value;
    }
    const existing = this.workspaceMembersInFlight.get(workspaceId);
    if (existing !== undefined) {
      return await existing;
    }

    const promise = (async (): Promise<Map<string, WorkspaceMemberInfo> | null> => {
      try {
        const stdout = await this.runCli([
          'workspace',
          'member',
          'list',
          workspaceId,
          '--output',
          'json',
        ]);
        const members = parseWorkspaceMembersPayload(JSON.parse(stdout) as unknown);
        if (members.size > 0) {
          this.workspaceMembersLastGood.set(workspaceId, members);
        }
        const effective =
          members.size > 0 ? members : (this.workspaceMembersLastGood.get(workspaceId) ?? members);
        this.setCached(this.workspaceMembersCache, workspaceId, effective, IDENTITY_TTL_MS);
        return effective;
      } catch {
        const stale = this.workspaceMembersLastGood.get(workspaceId);
        if (stale !== undefined) {
          this.setCached(this.workspaceMembersCache, workspaceId, stale, DEGRADED_CONTEXT_TTL_MS);
          return stale;
        }
        this.setCached(this.workspaceMembersCache, workspaceId, null, NEGATIVE_TTL_MS);
        return null;
      } finally {
        this.workspaceMembersInFlight.delete(workspaceId);
      }
    })();

    this.workspaceMembersInFlight.set(workspaceId, promise);
    return await promise;
  }

  private async getIssue(
    issueId: string,
    workspaceId: string | undefined,
  ): Promise<ParsedIssueRecord | null> {
    const key = `${workspaceId ?? ''}::${issueId}`;
    const cached = this.getCached(this.issueCache, key);
    if (cached !== undefined) {
      return cached.value;
    }
    const existing = this.issueInFlight.get(key);
    if (existing !== undefined) {
      return await existing;
    }

    const promise = (async (): Promise<ParsedIssueRecord | null> => {
      try {
        const args = ['issue', 'get', issueId];
        if (workspaceId !== undefined) {
          args.push('--workspace-id', workspaceId);
        }
        args.push('--output', 'json');
        const stdout = await this.runCli(args);
        const parsed = parseIssuePayload(JSON.parse(stdout) as unknown);
        if (parsed === undefined) {
          const stale = this.issueLastGood.get(key);
          if (stale !== undefined) {
            this.setCached(this.issueCache, key, stale, DEGRADED_CONTEXT_TTL_MS);
            return stale;
          }
          this.setCached(this.issueCache, key, null, NEGATIVE_TTL_MS);
          return null;
        }
        this.issueLastGood.set(key, parsed);
        const ttl = isCompletedIssue(parsed.status, parsed.statusCategory)
          ? ISSUE_DONE_TTL_MS
          : ISSUE_ACTIVE_TTL_MS;
        this.setCached(this.issueCache, key, parsed, ttl);
        return parsed;
      } catch {
        const stale = this.issueLastGood.get(key);
        if (stale !== undefined) {
          this.setCached(this.issueCache, key, stale, DEGRADED_CONTEXT_TTL_MS);
          return stale;
        }
        this.setCached(this.issueCache, key, null, NEGATIVE_TTL_MS);
        return null;
      } finally {
        this.issueInFlight.delete(key);
      }
    })();

    this.issueInFlight.set(key, promise);
    return await promise;
  }

  private async getIssueTree(
    rootIssue: ParsedIssueRecord,
    workspaceId: string | undefined,
  ): Promise<readonly ExternalTaskNode[] | null> {
    const key = `${workspaceId ?? ''}::${rootIssue.id}`;
    const cached = this.getCached(this.treeCache, key);
    if (cached !== undefined) {
      return cached.value;
    }
    const existing = this.treeInFlight.get(key);
    if (existing !== undefined) {
      return await existing;
    }

    const promise = (async (): Promise<readonly ExternalTaskNode[] | null> => {
      try {
        const args = ['issue', 'tree', rootIssue.id];
        if (workspaceId !== undefined) {
          args.push('--workspace-id', workspaceId);
        }
        args.push('--output', 'json');
        const stdout = await this.runCli(args);
        const nodes = parseIssueTreePayload(JSON.parse(stdout) as unknown, rootIssue);
        if (nodes.length > 0) {
          this.treeLastGood.set(key, nodes);
        }
        const effective = nodes.length > 0 ? nodes : (this.treeLastGood.get(key) ?? nodes);
        const ttl = isCompletedIssue(rootIssue.status, rootIssue.statusCategory)
          ? ISSUE_DONE_TTL_MS
          : ISSUE_ACTIVE_TTL_MS;
        this.setCached(this.treeCache, key, effective, ttl);
        return effective;
      } catch {
        const stale = this.treeLastGood.get(key);
        if (stale !== undefined) {
          this.setCached(this.treeCache, key, stale, DEGRADED_CONTEXT_TTL_MS);
          return stale;
        }
        this.setCached(this.treeCache, key, null, NEGATIVE_TTL_MS);
        return null;
      } finally {
        this.treeInFlight.delete(key);
      }
    })();

    this.treeInFlight.set(key, promise);
    return await promise;
  }

  private getCached<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
  ): CacheEntry<T> | undefined {
    const entry = cache.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (this.now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    return entry;
  }

  private setCached<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    value: T,
    ttlMs: number,
  ): void {
    cache.set(key, {
      value,
      expiresAt: this.now() + ttlMs,
    });
  }

  private async runCli(args: readonly string[]): Promise<string> {
    await this.acquireSlot();
    const startedAt = this.now();
    try {
      return await this.execCli(args, this.timeoutMs);
    } catch (error: unknown) {
      this.reportCliError(args, error, Math.max(0, this.now() - startedAt));
      throw error;
    } finally {
      this.releaseSlot();
    }
  }

  private reportCliError(args: readonly string[], error: unknown, durationMs: number): void {
    if (this.onError === undefined) {
      return;
    }
    const key = args.slice(0, 2).join(' ') || 'cli';
    const now = this.now();
    const prev = this.lastErrorLoggedAt.get(key);
    if (prev !== undefined && now - prev < ERROR_LOG_COOLDOWN_MS) {
      return;
    }
    this.lastErrorLoggedAt.set(key, now);
    try {
      this.onError({
        args,
        error,
        durationMs,
        isTimeout: isCliTimeoutError(error),
      });
    } catch {
      // 诊断回调异常绝不阻断优雅降级
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.activeCliCount < this.maxConcurrency) {
      this.activeCliCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waitQueue.push(() => {
        this.activeCliCount += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeCliCount = Math.max(0, this.activeCliCount - 1);
    const next = this.waitQueue.shift();
    if (next !== undefined) {
      next();
    }
  }
}

export function createMulticaIssueResolver(
  options?: MulticaIssueResolverOptions,
): ExternalTaskResolverPort {
  return new MulticaIssueResolver(options);
}
