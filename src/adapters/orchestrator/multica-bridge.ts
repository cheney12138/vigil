import { execFile } from 'node:child_process';

import { isHeadlessOrchestratedWorkdir } from '../../domain/headless-control.js';
import { parseMulticaWorkdirPath } from '../../domain/multica.js';
import type {
  OrchestratorBridgePort,
  OrchestratorCommentRequest,
  OrchestratorCommentResult,
} from '../../ports/index.js';

const VALID_ISSUE_ID_RE = /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F-]{8,}|[A-Z][A-Z0-9]+-\d+)$/u;
const VALID_WORKSPACE_ID_RE = /^[0-9a-zA-Z_-]{8,64}$/u;
const MAX_COMMENT_CHARS = 4000;
const DEFAULT_CLI_TIMEOUT_MS = 10_000;

export type MulticaCliExecutor = (
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  cwd?: string,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface MulticaOrchestratorBridgeOptions {
  readonly execCli?: MulticaCliExecutor;
  readonly timeoutMs?: number;
}

function truncateCodepoints(text: string, maxCodepoints: number): string {
  const chars = Array.from(text);
  return chars.length > maxCodepoints ? chars.slice(0, maxCodepoints).join('') : text;
}

function extractErrorText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    const msg =
      extractErrorText(rec['message']) ??
      extractErrorText(rec['error']) ??
      extractErrorText(rec['detail']) ??
      extractErrorText(rec['code']);
    if (msg !== undefined) {
      return msg;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function detectCliJsonFailure(stdout: string, stderr: string): string | undefined {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return stderr.trim() || `INVALID_JSON_OUTPUT: ${truncateCodepoints(trimmed, 200)}`;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const explicitError = extractErrorText(obj['error']);
  if (explicitError !== undefined) {
    return explicitError;
  }
  if (Array.isArray(obj['errors']) && obj['errors'].length > 0) {
    return extractErrorText(obj['errors'][0]) ?? 'MULTICA_CLI_ERRORS';
  }
  const status = typeof obj['status'] === 'string' ? obj['status'].trim().toLowerCase() : '';
  if (obj['ok'] === false || obj['success'] === false || status === 'error' || status === 'failed') {
    return (
      extractErrorText(obj['message']) ??
      extractErrorText(obj['detail']) ??
      extractErrorText(stderr) ??
      'MULTICA_CLI_FAILURE'
    );
  }
  return undefined;
}

function defaultExecMulticaCli(
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  cwd?: string,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const trimmedCwd = cwd?.trim();
    const child = execFile(
      'multica',
      [...args],
      {
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        ...(trimmedCwd !== undefined && trimmedCwd.length > 0 ? { cwd: trimmedCwd } : {}),
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr?.trim() || error.message;
          reject(new Error(detail));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );

    if (child.stdin !== null) {
      child.stdin.on('error', () => {
        /* ignore EPIPE if child exited early */
      });
      child.stdin.end(stdinText, 'utf8');
    }
  });
}

/**
 * Multica 无窗编排器回写适配器（Generic `OrchestratorBridgePort` 首个实现）。
 * 通过 `multica issue comment add <issueId> --content-stdin --output json`
 * 经 stdin 安全写入 UTF-8 评论，绝不拼接 shell 参数。
 */
export class MulticaOrchestratorBridge implements OrchestratorBridgePort {
  readonly provider = 'multica';

  private readonly execCli: MulticaCliExecutor;
  private readonly timeoutMs: number;

  constructor(options: MulticaOrchestratorBridgeOptions = {}) {
    this.execCli = options.execCli ?? defaultExecMulticaCli;
    this.timeoutMs =
      options.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_CLI_TIMEOUT_MS;
  }

  canHandle(input: { readonly cwd?: string; readonly issueId?: string }): boolean {
    return Boolean(input.issueId?.trim()) || isHeadlessOrchestratedWorkdir(input.cwd);
  }

  async postFollowUpComment(
    request: OrchestratorCommentRequest,
  ): Promise<OrchestratorCommentResult> {
    const issueId = request.issueId.trim();
    if (!VALID_ISSUE_ID_RE.test(issueId)) {
      return {
        ok: false,
        provider: this.provider,
        issueId: request.issueId,
        summary: '无效的 Multica Issue ID',
        error: 'INVALID_ISSUE_ID',
      };
    }

    const trimmedContent = request.content.trim();
    if (trimmedContent.length === 0) {
      return {
        ok: false,
        provider: this.provider,
        issueId,
        summary: '评论内容不能为空',
        error: 'EMPTY_CONTENT',
      };
    }

    const content = truncateCodepoints(trimmedContent, MAX_COMMENT_CHARS);
    const trimmedCwd = request.cwd?.trim();
    const cwd = trimmedCwd !== undefined && trimmedCwd.length > 0 ? trimmedCwd : undefined;
    const rawWorkspaceId =
      request.workspaceId?.trim() ||
      (cwd !== undefined ? parseMulticaWorkdirPath(cwd)?.workspaceId : undefined);
    const workspaceId =
      rawWorkspaceId !== undefined && VALID_WORKSPACE_ID_RE.test(rawWorkspaceId)
        ? rawWorkspaceId
        : undefined;
    const cliArgs = ['issue', 'comment', 'add', issueId];
    if (workspaceId !== undefined) {
      cliArgs.push('--workspace-id', workspaceId);
    }
    cliArgs.push('--content-stdin', '--output', 'json');

    try {
      const result = await this.execCli(
        cliArgs,
        content,
        this.timeoutMs,
        cwd,
      );
      const cliFailure = detectCliJsonFailure(result.stdout, result.stderr);
      if (cliFailure !== undefined) {
        return {
          ok: false,
          provider: this.provider,
          issueId,
          summary: '回写 Multica 评论失败',
          error: cliFailure,
        };
      }
      return {
        ok: true,
        provider: this.provider,
        issueId,
        summary: '已回写纠偏评论，等待平台唤醒重跑',
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        provider: this.provider,
        issueId,
        summary: '回写 Multica 评论失败',
        error: message,
      };
    }
  }
}
