import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseMulticaWorkdirPath } from '../../domain/multica.js';
import type { MulticaIssueContext, MulticaIssueNode } from '../../domain/types.js';
import type { MulticaIssueLookupInput, MulticaIssueResolverPort } from '../../ports/live.js';

const DEFAULT_CLI_TIMEOUT_MS = 3500;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const WORKSPACE_LIST_TTL_MS = 10 * 60 * 1000;
const ISSUE_ACTIVE_TTL_MS = 90 * 1000;
const ISSUE_DONE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_TTL_MS = 45 * 1000;
const MAX_PARENT_DEPTH = 4;

const ISSUE_CONTEXT_ID_RE = /\*\*Issue ID:\*\*\s*([0-9a-fA-F-]{8,})/iu;
const ISSUE_CONTEXT_FALLBACK_RE = /^Issue ID:\s*([0-9a-fA-F-]{8,})/imu;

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
  const cat = statusCategory?.trim().toLowerCase();
  if (cat === 'completed' || cat === 'canceled' || cat === 'cancelled') {
    return true;
  }
  const st = status?.trim().toLowerCase();
  return st === 'done' || st === 'completed' || st === 'canceled' || st === 'cancelled';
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

  return {
    id,
    identifier,
    title,
    ...(status === undefined ? {} : { status }),
    ...(statusCategory === undefined ? {} : { statusCategory }),
    ...(parentIssueId === undefined ? {} : { parentIssueId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(assignee === undefined ? {} : { assignee }),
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

function sortIssueTree(nodes: readonly MulticaIssueNode[]): MulticaIssueNode[] {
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
): readonly MulticaIssueNode[] {
  const byId = new Map<string, MulticaIssueNode>();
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
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * 只读 Multica Issue & 需求树解析适配器（实现 MulticaIssueResolverPort）。
 *
 * - 严禁写入任何外部状态或泄露 ~/.multica/config.json 中的 token；
 * - 所有本地文件缺失、CLI 未安装、超时或解析失败均优雅降级返回 undefined。
 */
export class MulticaIssueResolver implements MulticaIssueResolverPort {
  private readonly configPath: string;
  private readonly execCli: MulticaCliExecutor;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly now: () => number;

  private configCache: MulticaConfigSnapshot | undefined;
  private workspaceListCache: CacheEntry<Map<string, string> | null> | undefined;
  private workspaceListInFlight: Promise<Map<string, string> | null> | undefined;

  private readonly issueCache = new Map<string, CacheEntry<ParsedIssueRecord | null>>();
  private readonly issueInFlight = new Map<string, Promise<ParsedIssueRecord | null>>();

  private readonly treeCache = new Map<string, CacheEntry<readonly MulticaIssueNode[] | null>>();
  private readonly treeInFlight = new Map<string, Promise<readonly MulticaIssueNode[] | null>>();

  private readonly contextCache = new Map<string, CacheEntry<MulticaIssueContext | null>>();
  private readonly contextInFlight = new Map<string, Promise<MulticaIssueContext | undefined>>();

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
  }

  async resolveIssueContext(
    input: MulticaIssueLookupInput,
  ): Promise<MulticaIssueContext | undefined> {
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
      const cacheKey = `${workspaceId ?? ''}::${issueId}`;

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
      ).finally(() => {
        this.contextInFlight.delete(cacheKey);
      });
      this.contextInFlight.set(cacheKey, task);
      return await task;
    } catch {
      return undefined;
    }
  }

  private withCallerHints(
    ctx: MulticaIssueContext,
    taskShortId: string | undefined,
    subRepo: string | undefined,
  ): MulticaIssueContext {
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
  ): Promise<MulticaIssueContext | undefined> {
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
      rootIssue = parent;
    }

    const issueTree = await this.getIssueTree(rootIssue, effectiveWorkspaceId);

    const baseAppUrl = appUrl?.replace(/\/+$/u, '');
    const canBuildUrls =
      baseAppUrl !== undefined && baseAppUrl.length > 0 && workspaceSlug !== undefined;
    const issueUrl = canBuildUrls
      ? `${baseAppUrl}/${workspaceSlug}/issues/${currentIssue.id}`
      : undefined;
    const rootIssueUrl = canBuildUrls
      ? `${baseAppUrl}/${workspaceSlug}/issues/${rootIssue.id}`
      : undefined;

    const context: MulticaIssueContext = {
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
      ...(subRepo === undefined ? {} : { targetRepo: subRepo }),
      ...(issueUrl === undefined ? {} : { issueUrl }),
      rootIssueId: rootIssue.id,
      ...(rootIssue.identifier.length === 0 ? {} : { rootIdentifier: rootIssue.identifier }),
      ...(rootIssue.title.length === 0 ? {} : { rootTitle: rootIssue.title }),
      ...(rootIssueUrl === undefined ? {} : { rootIssueUrl }),
      ...(issueTree === null || issueTree.length === 0 ? {} : { issueTree }),
    };

    const ttl = isCompletedIssue(currentIssue.status, currentIssue.statusCategory)
      ? ISSUE_DONE_TTL_MS
      : ISSUE_ACTIVE_TTL_MS;
    this.setCached(this.contextCache, cacheKey, context, ttl);
    return context;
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
        this.workspaceListCache = {
          value: map,
          expiresAt: this.now() + WORKSPACE_LIST_TTL_MS,
        };
        return map;
      } catch {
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
          this.setCached(this.issueCache, key, null, NEGATIVE_TTL_MS);
          return null;
        }
        const ttl = isCompletedIssue(parsed.status, parsed.statusCategory)
          ? ISSUE_DONE_TTL_MS
          : ISSUE_ACTIVE_TTL_MS;
        this.setCached(this.issueCache, key, parsed, ttl);
        return parsed;
      } catch {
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
  ): Promise<readonly MulticaIssueNode[] | null> {
    const key = `${workspaceId ?? ''}::${rootIssue.id}`;
    const cached = this.getCached(this.treeCache, key);
    if (cached !== undefined) {
      return cached.value;
    }
    const existing = this.treeInFlight.get(key);
    if (existing !== undefined) {
      return await existing;
    }

    const promise = (async (): Promise<readonly MulticaIssueNode[] | null> => {
      try {
        const args = ['issue', 'tree', rootIssue.id];
        if (workspaceId !== undefined) {
          args.push('--workspace-id', workspaceId);
        }
        args.push('--output', 'json');
        const stdout = await this.runCli(args);
        const nodes = parseIssueTreePayload(JSON.parse(stdout) as unknown, rootIssue);
        const ttl = isCompletedIssue(rootIssue.status, rootIssue.statusCategory)
          ? ISSUE_DONE_TTL_MS
          : ISSUE_ACTIVE_TTL_MS;
        this.setCached(this.treeCache, key, nodes, ttl);
        return nodes;
      } catch {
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
    try {
      return await this.execCli(args, this.timeoutMs);
    } finally {
      this.releaseSlot();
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
): MulticaIssueResolverPort {
  return new MulticaIssueResolver(options);
}
