import {
  listExternalTaskProviders,
  parseExternalTaskPromptMeta,
  parseExternalTaskWorkdirPath,
} from './external-task.js';
import type { ExternalTaskProviderParser } from './types.js';
import {
  type ShellToken,
  extractCommandSubstitutions,
  extractShellRedirections,
  extractShellWrapperCommand,
  parseGitCommandTokens,
  scanCommandSubstitutionEnd,
  shellCommandBasename,
  tokenizeShellSegment,
  unwrapPrivilegeTokens,
} from './shell-command-utils.js';

export type ExecutionSurface = 'interactive' | 'headless_orchestrated';

export type HeadlessSteeringMode = 'soft_inject' | 'hard_brake';

export interface PendingHeadlessSteeringSummary {
  readonly id: string;
  readonly mode: HeadlessSteeringMode;
  readonly message: string;
  readonly createdAt: number;
  readonly sessionId?: string;
}

export type SteeringDeliveryAction = 'soft_inject' | 'external_comment' | 'copy';

export interface WaveSteeringCapabilities {
  readonly canSoftInject: boolean;
  readonly canHardBrake: boolean;
  readonly canStopAutoBlock?: boolean;
  readonly preferredDeliveryAction?: SteeringDeliveryAction;
  readonly note?: string;
}

const STOP_AUTO_BLOCK_AGENTS: ReadonlySet<string> = new Set([
  'claude',
  'claude-code',
  'workbuddy',
  'dsh',
  'codex',
  'pi',
  'pi-agent',
]);

const AGY_STEERING_AGENTS: ReadonlySet<string> = new Set([
  'antigravity',
  'agy',
]);

const HARD_BRAKE_ONLY_AGENTS: ReadonlySet<string> = new Set([
  'copilot',
  'copilot-cli',
]);

const HARD_BRAKE_ONLY_NOTE = '当前客户端不支持静默软注入，仅支持工具调用急停';

/**
 * 解析指定 Agent 类型在运行波次上的实时纠偏、急停与 Stop 自动拦截能力矩阵。
 */
export function resolveWaveSteeringCapabilities(
  agentType: string | undefined,
): WaveSteeringCapabilities {
  if (typeof agentType !== 'string') {
    return {
      canSoftInject: false,
      canHardBrake: false,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
    };
  }
  const normalized = agentType.trim().toLowerCase();
  if (normalized.length === 0) {
    return {
      canSoftInject: false,
      canHardBrake: false,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
    };
  }
  if (STOP_AUTO_BLOCK_AGENTS.has(normalized)) {
    return {
      canSoftInject: true,
      canHardBrake: true,
      canStopAutoBlock: true,
      preferredDeliveryAction: 'soft_inject',
    };
  }
  if (AGY_STEERING_AGENTS.has(normalized)) {
    return {
      canSoftInject: true,
      canHardBrake: true,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'soft_inject',
    };
  }
  if (HARD_BRAKE_ONLY_AGENTS.has(normalized)) {
    return {
      canSoftInject: false,
      canHardBrake: true,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
      note: HARD_BRAKE_ONLY_NOTE,
    };
  }
  return {
    canSoftInject: false,
    canHardBrake: false,
    canStopAutoBlock: false,
    preferredDeliveryAction: 'copy',
  };
}

/**
 * 按波次运行态与宿主能力诚实决定交付异常动作路由（能直发就不复制）。
 */
export function resolvePreferredDeliveryAction(input: {
  readonly capabilities: WaveSteeringCapabilities | undefined;
  readonly isRunning: boolean;
  readonly hasExternalTask?: boolean;
}): SteeringDeliveryAction {
  if (input.isRunning && input.capabilities?.canSoftInject === true) {
    return 'soft_inject';
  }
  if (input.hasExternalTask === true) {
    return 'external_comment';
  }
  return 'copy';
}

export interface HeadlessGitGuardMatch {
  readonly kind: 'git_push' | 'git_commit';
  readonly label: string;
  readonly reason: string;
}

const GIT_PUSH_MATCH: HeadlessGitGuardMatch = {
  kind: 'git_push',
  label: '无窗运行时推送远端',
  reason: '后台任务准备推送代码到远程，可先点「查看改动」确认；如有问题点「退回修改」，AI 会按意见继续改',
};

const GIT_COMMIT_MATCH: HeadlessGitGuardMatch = {
  kind: 'git_commit',
  label: '无窗运行时本地提交',
  reason: '后台任务准备提交代码，可先点「查看改动」确认；如有问题点「退回修改」，AI 会按意见继续改',
};

const MAX_SHELL_UNWRAP_DEPTH = 3;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/u;
const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'command',
  'builtin',
  'exec',
  'nohup',
  'time',
]);
const GIT_COMMIT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-C',
  '--reuse-message',
  '-c',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--author',
  '--date',
  '-t',
  '--template',
  '--cleanup',
  '--pathspec-from-file',
  '--trailer',
]);
const GIT_PUSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--repo',
  '-o',
  '--push-option',
  '--receive-pack',
  '--exec',
]);

/**
 * 判断工作目录是否属于无窗托管编排运行时（由已注册外部任务解析器匹配工作目录锚点）。
 * 普通交互式项目目录一律返回 false。
 */
export function isHeadlessOrchestratedWorkdir(
  cwd: string | undefined,
  parsers?: readonly ExternalTaskProviderParser[],
): boolean {
  if (typeof cwd !== 'string') {
    return false;
  }
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length === 0) {
    return false;
  }
  const activeParsers = parsers ?? listExternalTaskProviders();
  return (
    parseExternalTaskWorkdirPath(normalized, activeParsers) !== undefined ||
    activeParsers.some((parser) => parser.isHeadlessWorkdir?.(normalized) === true)
  );
}

/**
 * 确定性判断当前会话执行面：`interactive` vs `headless_orchestrated`。
 * 仅依据结构化运行时信号（workdir、显式外部任务/orchestrator 元数据、环境变量或严格锚定的结构化信封头），
 * 绝不因交互式对话中随口提及平台关键字而误判。
 */
export function detectExecutionSurface(
  input: {
    readonly cwd?: string;
    readonly hasExternalTask?: boolean;
    readonly externalTaskId?: string;
    readonly headlessEnvFlag?: boolean;
    readonly orchestrator?: string;
    readonly currentTurnPrompt?: string;
    readonly userPrompt?: string;
  },
  parsers?: readonly ExternalTaskProviderParser[],
): ExecutionSurface {
  const activeParsers = parsers ?? listExternalTaskProviders();
  if (
    isHeadlessOrchestratedWorkdir(input.cwd, activeParsers) ||
    input.hasExternalTask === true ||
    input.headlessEnvFlag === true ||
    (typeof input.externalTaskId === 'string' && input.externalTaskId.trim().length > 0) ||
    (typeof input.orchestrator === 'string' && input.orchestrator.trim().length > 0)
  ) {
    return 'headless_orchestrated';
  }
  const prompt = input.currentTurnPrompt ?? input.userPrompt;
  if (typeof prompt === 'string') {
    const trimmed = prompt.trim();
    if (
      trimmed.length > 0 &&
      (activeParsers.some((parser) => parser.matchesStructuredHeadlessPrompt?.(trimmed) === true) ||
        parseExternalTaskPromptMeta(trimmed, activeParsers) !== undefined)
    ) {
      return 'headless_orchestrated';
    }
  }
  return 'interactive';
}

function splitGuardSegmentStrings(command: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '$' && next === '(') {
        i = scanCommandSubstitutionEnd(command, i);
        continue;
      }
      if (ch === '`') {
        inBacktick = true;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '$' && next === '(') {
      i = scanCommandSubstitutionEnd(command, i);
      continue;
    }

    let sepLen = 0;
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '(' || ch === ')') {
      sepLen = 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      sepLen = 2;
    } else if (ch === '|' && command[i - 1] !== '>') {
      sepLen = 1;
    } else if (ch === '&' && next !== '>' && command[i - 1] !== '>' && command[i - 1] !== '<') {
      sepLen = 1;
    }

    if (sepLen > 0) {
      const piece = command.slice(start, i).trim();
      if (piece.length > 0) parts.push(piece);
      i += sepLen - 1;
      start = i + 1;
    }
  }

  const tail = command.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function splitShellSegmentsTokens(command: string): ShellToken[][] {
  const segmentStrings = splitGuardSegmentStrings(command);
  const result: ShellToken[][] = [];
  for (const seg of segmentStrings) {
    const rawTokens = tokenizeShellSegment(seg);
    const { cleanTokens } = extractShellRedirections(rawTokens);
    if (cleanTokens.length > 0) {
      result.push([...cleanTokens]);
    }
  }
  return result;
}

function classifyGitSegment(
  tokens: readonly ShellToken[],
  depth: number,
): 'git_push' | 'git_commit' | undefined {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!tok.wasQuoted && ENV_ASSIGNMENT_RE.test(tok.text)) {
      idx += 1;
      continue;
    }
    const base = shellCommandBasename(tok.text);
    if (base === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const envTok = tokens[idx]!;
        const envArg = envTok.text;
        if (
          (!envTok.wasQuoted && ENV_ASSIGNMENT_RE.test(envArg)) ||
          envArg === '-i' ||
          envArg === '--ignore-environment'
        ) {
          idx += 1;
          continue;
        }
        if (
          envArg === '-u' ||
          envArg === '--unset' ||
          envArg === '-C' ||
          envArg === '--chdir' ||
          envArg === '-S' ||
          envArg === '--split-string'
        ) {
          idx += 2;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'sudo' || base === 'doas' || base === 'su') {
      const { innerTokens } = unwrapPrivilegeTokens(tokens.slice(idx));
      idx = tokens.length - innerTokens.length;
      continue;
    }
    if (base === 'timeout') {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.text.startsWith('-')) {
        const flag = tokens[idx]!.text;
        if (flag === '-s' || flag === '-k') {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      if (idx < tokens.length && /^\d+[smhd]?$/iu.test(tokens[idx]!.text)) {
        idx += 1;
      }
      continue;
    }
    if (WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) {
    return undefined;
  }

  const remaining = tokens.slice(idx);
  const innerScript = extractShellWrapperCommand(remaining);
  if (innerScript !== undefined && depth < MAX_SHELL_UNWRAP_DEPTH) {
    return matchGitGuardKind(innerScript, depth + 1);
  }

  const cmdToken = remaining[0]!;
  if (shellCommandBasename(cmdToken.text) !== 'git') {
    return undefined;
  }

  const { subcommand, subArgs, hadHelpOrVersionBeforeSubcmd } = parseGitCommandTokens(remaining);
  if (hadHelpOrVersionBeforeSubcmd || (subcommand !== 'push' && subcommand !== 'commit')) {
    return undefined;
  }

  // 检查子命令选项（遇 `--` 后不再当作选项解析，且跳过带值参数如 `-m "--dry-run"`）
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!.text;
    if (arg === '--') {
      break;
    }
    if (subcommand === 'commit') {
      if (GIT_COMMIT_VALUE_FLAGS.has(arg) || /^-[A-Za-z]*[mFCct]$/u.test(arg)) {
        i += 1;
        continue;
      }
    } else if (subcommand === 'push') {
      if (GIT_PUSH_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
    }
    if (arg === '--help' || arg === '-h' || arg === '--dry-run') {
      return undefined;
    }
    if (subcommand === 'push' && /^-[A-Za-z]*n[A-Za-z]*$/u.test(arg)) {
      return undefined;
    }
  }

  return subcommand === 'push' ? 'git_push' : 'git_commit';
}

function matchGitGuardKind(command: string, depth: number): 'git_push' | 'git_commit' | undefined {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return undefined;
  }

  let hasCommit = false;

  if (depth < MAX_SHELL_UNWRAP_DEPTH) {
    for (const subCmd of extractCommandSubstitutions(command)) {
      const subHit = matchGitGuardKind(subCmd, depth + 1);
      if (subHit === 'git_push') {
        return 'git_push';
      }
      if (subHit === 'git_commit') {
        hasCommit = true;
      }
    }
  }

  const segments = splitShellSegmentsTokens(command);
  for (const tokens of segments) {
    const hit = classifyGitSegment(tokens, depth);
    if (hit === 'git_push') {
      return 'git_push';
    }
    if (hit === 'git_commit') {
      hasCommit = true;
    }
  }

  return hasCommit ? 'git_commit' : undefined;
}

/**
 * 纯确定性无窗防乱推/防乱提交护栏：
 * - 支持链式命令（`&&` / `||` / `;` / `|`）、子 Shell（`sh -c` / `bash -lc`）、命令替换（`$(...)` / `` `...` ``）、紧贴重定向与前置环境变量；
 * - 优先返回 `git_push`（若同一条链式命令既 commit 又 push）；
 * - 放行只读 git 命令、`--dry-run` / `-n`（push） / `--help` 以及引号内文本（`echo "git push"`），并防止 `-m "--dry-run"` 等参数值伪装绕过。
 */
export function matchHeadlessGitWriteGuard(command: string): HeadlessGitGuardMatch | undefined {
  const hit = matchGitGuardKind(command, 0);
  if (hit === 'git_push') return GIT_PUSH_MATCH;
  if (hit === 'git_commit') return GIT_COMMIT_MATCH;
  return undefined;
}

/**
 * 构造下发给无窗运行时模型的实时纠偏/急停指令文本。
 */
export function formatHeadlessSteeringMessage(input: {
  readonly mode: HeadlessSteeringMode;
  readonly message: string;
}): string {
  const msg = input.message.trim();
  if (input.mode === 'hard_brake') {
    return `【Vigil 人类紧急叫停】请立即停止当前方向的改动，严禁继续执行 git commit / git push！人类指令：${msg}。请先汇报当前进度并等待下一步指示。`;
  }
  return `【Vigil 人类实时纠偏】请立刻采纳以下约束并调整当前执行方案：${msg}`;
}
