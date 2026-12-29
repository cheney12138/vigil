import {
  listExternalTaskProviders,
  parseExternalTaskPromptMeta,
  parseExternalTaskWorkdirPath,
} from './external-task.js';
import type { ExternalTaskProviderParser } from './types.js';
import {
  type ShellToken,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  parseGitCommandTokens,
  parseGitPushDetails,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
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
  reason: '后台任务准备推送代码到远程，可先点「审阅」查看改动；在审阅窗点「退回修改」（或卡片更多菜单点「退回并写意见」），AI 会按意见继续改',
};

const GIT_COMMIT_MATCH: HeadlessGitGuardMatch = {
  kind: 'git_commit',
  label: '无窗运行时本地提交',
  reason: '后台任务准备提交代码，可先点「审阅」查看改动；在审阅窗点「退回修改」（或卡片更多菜单点「退回并写意见」），AI 会按意见继续改',
};

const MAX_SHELL_UNWRAP_DEPTH = 4;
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

const SHELL_CONTROL_PREFIXES: ReadonlySet<string> = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  '!',
  '{',
  '}',
]);

function stripLeadingControlKeywords(tokens: readonly ShellToken[]): readonly ShellToken[] {
  let idx = 0;
  while (idx < tokens.length && !tokens[idx]!.wasQuoted && SHELL_CONTROL_PREFIXES.has(tokens[idx]!.text)) {
    idx += 1;
  }
  return idx > 0 ? tokens.slice(idx) : tokens;
}

function hasHelpOrDryRunFlagForCommit(subArgs: readonly ShellToken[]): boolean {
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!.text;
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h' || arg === '--dry-run') {
      return true;
    }
    if (GIT_COMMIT_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      continue;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k]!;
        if (ch === 'm' || ch === 'F' || ch === 'C' || ch === 'c' || ch === 't') {
          if (k === arg.length - 1 && i + 1 < subArgs.length) {
            i += 1;
          }
          break;
        }
      }
    }
  }
  return false;
}

function hasHelpFlagForPush(subArgs: readonly ShellToken[]): boolean {
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!.text;
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h') {
      return true;
    }
    if (GIT_PUSH_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      continue;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k]!;
        if (ch === 'o') {
          // Everything after `-o` is the attached push option value.
          break;
        }
        if (ch === 'h') return true;
      }
    }
  }
  return false;
}

function classifyGitSegment(
  rawTokens: readonly ShellToken[],
  depth: number,
): 'git_push' | 'git_commit' | undefined {
  const { cleanTokens } = extractShellRedirections(rawTokens);
  const tokens = stripLeadingControlKeywords(cleanTokens);
  if (tokens.length === 0) {
    return undefined;
  }

  let hasCommit = false;

  if (depth < MAX_SHELL_UNWRAP_DEPTH) {
    for (const nested of extractNestedShellCommands(tokens)) {
      const nestedHit = matchGitGuardKind(nested, depth + 1);
      if (nestedHit === 'git_push') {
        return 'git_push';
      }
      if (nestedHit === 'git_commit') {
        hasCommit = true;
      }
    }
  }

  const { innerTokens } = unwrapCommandPrefix(tokens);
  if (innerTokens.length === 0) {
    return hasCommit ? 'git_commit' : undefined;
  }

  const cmdToken = innerTokens[0]!;
  if (shellCommandBasename(cmdToken.text) !== 'git') {
    return hasCommit ? 'git_commit' : undefined;
  }

  const { subcommand, subArgs, hadHelpOrVersionBeforeSubcmd } = parseGitCommandTokens(innerTokens);
  if (hadHelpOrVersionBeforeSubcmd || (subcommand !== 'push' && subcommand !== 'commit')) {
    return hasCommit ? 'git_commit' : undefined;
  }

  if (subcommand === 'push') {
    if (hasHelpFlagForPush(subArgs)) {
      return hasCommit ? 'git_commit' : undefined;
    }
    const pushDetails = parseGitPushDetails(subArgs);
    if (pushDetails.isDryRun) {
      return hasCommit ? 'git_commit' : undefined;
    }
    return 'git_push';
  }

  if (hasHelpOrDryRunFlagForCommit(subArgs)) {
    return hasCommit ? 'git_commit' : undefined;
  }
  return 'git_commit';
}

function matchGitGuardKind(command: string, depth: number): 'git_push' | 'git_commit' | undefined {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return undefined;
  }

  const stripped = stripSafeShellHeredocs(command);
  if (stripped.trim().length === 0) {
    return undefined;
  }

  let hasCommit = false;

  if (depth < MAX_SHELL_UNWRAP_DEPTH) {
    for (const subCmd of extractCommandSubstitutions(stripped)) {
      const subHit = matchGitGuardKind(subCmd, depth + 1);
      if (subHit === 'git_push') {
        return 'git_push';
      }
      if (subHit === 'git_commit') {
        hasCommit = true;
      }
    }
  }

  for (const statement of splitShellStatements(stripped)) {
    for (const pipeSeg of splitShellPipeSegments(statement)) {
      const rawTokens = tokenizeShellSegment(pipeSeg);
      const hit = classifyGitSegment(rawTokens, depth);
      if (hit === 'git_push') {
        return 'git_push';
      }
      if (hit === 'git_commit') {
        hasCommit = true;
      }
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
