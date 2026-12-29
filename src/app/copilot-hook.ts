// ============================================================================
// GitHub Copilot CLI (`copilot`) Hook 入口与原子安装器
//
// 设计红线（GitHub Copilot CLI 官方规范）：
// 1. 配置文件独立存放于 `$COPILOT_HOME/hooks/vigil.json`（默认 `~/.copilot/hooks/vigil.json`），
//    绝不覆盖用户或第三方工具（如 `codeisland.json`）的其它 hook 文件；
// 2. Copilot CLI 的 `preToolUse` Hook 是 **fail-closed** 的——脚本崩溃或非 0 退出码
//    都会直接错误阻断工具执行！因此本模块必须在最外层 `try/catch` 兜底：
//    - 遇到解析失败 / IPC 超时 / 未知错误时一律 fail-open（输出 `{"permissionDecision":"allow"}`
//      并正常以退出码 0 结束）；
//    - 只有在 Policy Engine 明确命中拦截规则（`decision === "deny"`）时才返回
//      `{"permissionDecision":"deny","permissionDecisionReason":"..."}` 且以退出码 0 正常退出。
// 3. 防递归隔离：若 `process.env.VIGIL_INTERNAL_CALL === '1'`，直接放行退出。
// ============================================================================

import { existsSync, readFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  consumeHeadlessSteeringSync,
  isHeadlessRuntimeProcess,
} from '../adapters/headless-steering/fs-steering-store.js';
import { defaultSocketPath } from '../adapters/ipc/index.js';
import { buildPrivateProjectHandbookHintSync } from '../adapters/managed-artifacts/fs-handbook-store.js';
import { formatDisplayPath, vigilProjectPolicyPath } from '../adapters/managed-artifacts/paths.js';
import {
  recordPolicyHitBestEffort,
  type PolicyHitRecordInput,
} from '../adapters/smartflow/policy-hit-recorder.js';
import { FileTraceRecorder } from '../adapters/trace-recorder/index.js';
import type {
  BeaconEvent,
  BeaconEventKind,
  TerminalRoutingHint,
  TraceRecorderPort,
} from '../ports/index.js';
import { defaultCliDistPath } from './agy-hook.js';
import {
  BEACON_TIMEOUT_MS,
  asRecord,
  clipSnippet,
  pickString,
  sendBeaconFast,
} from './claude-hook.js';
import {
  buildVigilHookCommand,
  parseJsoncObject,
  readOptionalTextFile,
  writeTextFilePreservingSymlink,
} from './config-file-editor.js';
import {
  appendSkillRunCommandGuide,
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from './hooks/unified-hook-pipeline.js';
import { runImmuneShadowStopHook } from './immune-shadow-hook.js';
import { captureTerminalRoutingHint } from './terminal-env.js';
import { registerDefaultExternalTaskProviders } from './external-task-providers.js';

export const COPILOT_HOOK_AGENT_TYPE = 'copilot';

const COPILOT_HOOK_MARKERS: readonly string[] = ['copilot-hook', 'vigil-copilot-hook'];
const HOOK_TIMEOUT_SEC = 5;

const COPILOT_HOOK_EVENTS = [
  'sessionStart',
  'userPromptSubmitted',
  'preToolUse',
  'postToolUse',
  'errorOccurred',
  'sessionEnd',
] as const;

export type CopilotHookEventName = (typeof COPILOT_HOOK_EVENTS)[number];

const COPILOT_BEACON_EVENT_MAP: Readonly<Record<string, BeaconEventKind>> = {
  sessionstart: 'session_start',
  userpromptsubmitted: 'user_prompt_submit',
  pretooluse: 'tool_start',
  posttooluse: 'tool_end',
  erroroccurred: 'agent_settled',
  stop: 'agent_settled',
  sessionend: 'session_end',
};

const COPILOT_SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'powershell',
  'pwsh',
  'run_command',
  'exec_command',
  'shell_command',
  'run_shell_command',
  'execute_command',
  'terminal',
]);

export function defaultCopilotRootDir(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['COPILOT_HOME']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return join(homeDir, '.copilot');
}

export function defaultCopilotHooksDir(copilotRoot?: string): string {
  return join(copilotRoot ?? defaultCopilotRootDir(), 'hooks');
}

export function defaultCopilotHookPath(copilotRoot?: string): string {
  return join(defaultCopilotHooksDir(copilotRoot), 'vigil.json');
}

export function buildCopilotHookCommand(
  cliDistPath: string,
  eventName: CopilotHookEventName,
  nodeExecutable?: string,
): string {
  return buildVigilHookCommand(
    cliDistPath,
    `copilot-hook --event ${eventName}`,
    nodeExecutable,
  );
}

export interface InstallCopilotHookOptions {
  readonly hookPath?: string;
  readonly hooksDir?: string;
  readonly copilotRoot?: string;
  readonly cliDistPath?: string;
  readonly uninstall?: boolean;
  readonly nodeExecutable?: string;
}

export interface InstallCopilotHookResult {
  readonly hookPath: string;
  readonly cliDistPath: string;
  readonly hookCommand: string;
  readonly installed: boolean;
  readonly changed: boolean;
}

function resolveCopilotHookPath(options: {
  readonly hookPath?: string;
  readonly hooksDir?: string;
  readonly copilotRoot?: string;
}): string {
  if (options.hookPath !== undefined) return options.hookPath;
  if (options.hooksDir !== undefined) return join(options.hooksDir, 'vigil.json');
  return defaultCopilotHookPath(options.copilotRoot);
}

function hasCopilotMarkerInHooksMap(hooksMap: Record<string, unknown> | undefined): boolean {
  if (hooksMap === undefined) return false;
  for (const entries of Object.values(hooksMap)) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      const rec = asRecord(item);
      if (rec === undefined) continue;
      const cmd = typeof rec.bash === 'string' ? rec.bash : typeof rec.command === 'string' ? rec.command : '';
      if (COPILOT_HOOK_MARKERS.some((marker) => cmd.includes(marker))) {
        return true;
      }
    }
  }
  return false;
}

export function isCopilotHookInstalled(
  options: {
    readonly hookPath?: string;
    readonly hooksDir?: string;
    readonly copilotRoot?: string;
  } = {},
): boolean {
  const hookPath = resolveCopilotHookPath(options);
  try {
    const raw = readFileSync(hookPath, 'utf8');
    if (raw.trim().length === 0) return false;
    const parsed = parseJsoncObject(raw, hookPath);
    return hasCopilotMarkerInHooksMap(asRecord(parsed.hooks));
  } catch {
    return false;
  }
}

export async function installCopilotHook(
  options: InstallCopilotHookOptions = {},
): Promise<InstallCopilotHookResult> {
  const hookPath = resolveCopilotHookPath(options);
  const cliDistPath = options.cliDistPath ?? defaultCliDistPath();
  const sampleCommand = buildCopilotHookCommand(
    cliDistPath,
    'preToolUse',
    options.nodeExecutable,
  );

  if (options.uninstall === true) {
    const existing = await readOptionalTextFile(hookPath);
    if (existing === undefined) {
      return {
        hookPath,
        cliDistPath,
        hookCommand: sampleCommand,
        installed: false,
        changed: false,
      };
    }
    await unlink(hookPath).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    });
    return {
      hookPath,
      cliDistPath,
      hookCommand: sampleCommand,
      installed: false,
      changed: true,
    };
  }

  const hooks: Record<string, unknown> = {};
  for (const eventName of COPILOT_HOOK_EVENTS) {
    hooks[eventName] = [
      {
        type: 'command',
        timeoutSec: HOOK_TIMEOUT_SEC,
        bash: buildCopilotHookCommand(cliDistPath, eventName, options.nodeExecutable),
      },
    ];
  }

  const payload = {
    version: 1,
    hooks,
  };
  const nextContent = `${JSON.stringify(payload, null, 2)}\n`;
  const existing = await readOptionalTextFile(hookPath);
  if (existing === nextContent) {
    return {
      hookPath,
      cliDistPath,
      hookCommand: sampleCommand,
      installed: true,
      changed: false,
    };
  }

  await writeTextFilePreservingSymlink(hookPath, nextContent);
  return {
    hookPath,
    cliDistPath,
    hookCommand: sampleCommand,
    installed: true,
    changed: true,
  };
}

// ============================================================================
// Copilot CLI Hook 主处理器（严格 fail-open 兜底）
// ============================================================================

export interface CopilotHookDeps {
  readonly eventName?: string;
  readonly socketPath?: string;
  readonly sendBeacon?: (event: BeaconEvent) => Promise<boolean | void> | boolean | void;
  readonly now?: () => number;
  readonly policy?: AgentPulsePolicy;
  readonly globalPolicyPath?: string;
  readonly traceRecorder?: TraceRecorderPort;
  readonly beaconTimeoutMs?: number;
  readonly terminal?: TerminalRoutingHint;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly steeringDir?: string;
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly dangerousCommandGuardEnabled?: boolean;
  /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容。 */
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
  readonly preventInteractiveHangEnabled?: boolean;
  readonly secretGuardEnabled?: boolean;
  readonly runtimeGuardrailHintsEnabled?: boolean;
  readonly isHeadless?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly policyDbPath?: string;
}

export interface CopilotHookResult {
  readonly stdoutJson?: Record<string, unknown>;
}

const PRE_TOOL_ALLOW_RESULT: CopilotHookResult = {
  stdoutJson: { permissionDecision: 'allow' },
};

function parseToolArgsRecord(raw: unknown): Record<string, unknown> {
  const direct = asRecord(raw);
  if (direct !== undefined) return direct;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        return asRecord(JSON.parse(trimmed)) ?? {};
      } catch {
        return {};
      }
    }
  }
  return {};
}

function toEpochMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function resolveBeaconSender(deps: CopilotHookDeps): (event: BeaconEvent) => Promise<void> {
  if (deps.sendBeacon !== undefined) {
    const sender = deps.sendBeacon;
    return async (event) => {
      try {
        await sender(event);
      } catch {
        /* fail-safe */
      }
    };
  }
  const socketPath = deps.socketPath ?? defaultSocketPath();
  const timeoutMs = deps.beaconTimeoutMs ?? BEACON_TIMEOUT_MS;
  return async (event) => {
    try {
      await sendBeaconFast(socketPath, event, timeoutMs);
    } catch {
      /* fail-safe */
    }
  };
}

function recordCopilotDecision(
  deps: CopilotHookDeps,
  data: {
    readonly action: 'deny' | 'confirm';
    readonly ruleId: string;
    readonly reason: string;
    readonly command: string;
    readonly cwd: string;
  },
): void {
  if (
    deps.traceRecorder === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return;
  }
  try {
    const recorder = deps.traceRecorder ?? new FileTraceRecorder({ source: 'hook' });
    recorder.record('hook_decision', {
      agentType: COPILOT_HOOK_AGENT_TYPE,
      action: data.action,
      ruleId: data.ruleId,
      reason: data.reason,
      command: data.command.slice(0, 160),
      cwd: data.cwd,
    });
  } catch {
    /* fail-safe */
  }
}

function buildSessionStartContext(cwd: string, deps: CopilotHookDeps): string | undefined {
  if (cwd.length === 0) return undefined;
  const parts: string[] = [];
  try {
    const handbookHint = buildPrivateProjectHandbookHintSync(cwd, {
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
    });
    if (handbookHint !== undefined) {
      parts.push(handbookHint);
    }
  } catch {
    /* fail-safe */
  }

  try {
    const pathOpts = {
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
    };
    const policyPath = vigilProjectPolicyPath(cwd, pathOpts);
    if (existsSync(policyPath)) {
      const raw = readFileSync(policyPath, 'utf8');
      const parsed = asRecord(JSON.parse(raw));
      const guards = Array.isArray(parsed?.commandGuards) ? parsed.commandGuards.length : 0;
      const codeRules = Array.isArray(parsed?.codeRules) ? parsed.codeRules.length : 0;
      if (guards + codeRules > 0) {
        const displayPath = formatDisplayPath(policyPath, deps.homeDir ?? homedir());
        parts.push(`[Vigil 安全门禁] 本项目已启用 ${guards + codeRules} 条规则（${displayPath}）`);
      }
    }
  } catch {
    /* fail-safe */
  }

  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function extractCopilotPostToolErrorText(root: Record<string, unknown>): string | undefined {
  const direct = pickString(root, [
    'error_message',
    'errorMessage',
    'error_text',
    'errorText',
    'stderr',
    'error',
    'message',
    'reason',
  ]);
  if (direct !== undefined) {
    return direct.slice(0, 2000);
  }
  const errorObj = asRecord(root.error);
  const fromErrorObj = pickString(errorObj, ['message', 'error', 'stderr', 'text', 'output']);
  if (fromErrorObj !== undefined) {
    return fromErrorObj.slice(0, 2000);
  }
  for (const key of ['tool_response', 'toolResponse', 'tool_result', 'toolResult', 'result', 'output']) {
    const raw = root[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim().slice(0, 2000);
    }
    const rec = asRecord(raw);
    const fromRec = pickString(rec, [
      'error_message',
      'errorMessage',
      'error_text',
      'errorText',
      'stderr',
      'error',
      'message',
      'reason',
      'output',
      'content',
      'text',
      'textResultForLlm',
    ]);
    if (fromRec !== undefined) {
      return fromRec.slice(0, 2000);
    }
    const nestedErr = asRecord(rec?.error);
    const fromNestedErr = pickString(nestedErr, ['message', 'error', 'stderr', 'text', 'output']);
    if (fromNestedErr !== undefined) {
      return fromNestedErr.slice(0, 2000);
    }
  }
  return undefined;
}

function detectToolResultError(root: Record<string, unknown>): boolean {
  if (root.isError === true || root.is_error === true || root.success === false) {
    return true;
  }
  const resultObj = asRecord(root.toolResult ?? root.tool_result);
  if (resultObj === undefined) return false;
  const resultType = typeof resultObj.resultType === 'string' ? resultObj.resultType.toLowerCase() : '';
  return (
    resultType === 'failure' ||
    resultType === 'error' ||
    resultObj.isError === true ||
    resultObj.is_error === true ||
    resultObj.success === false
  );
}

/**
 * Copilot CLI Hook 主处理函数（严格 fail-open：任何异常均不阻断 Copilot 工具执行）。
 */
export async function handleCopilotHook(
  payload: unknown,
  deps: CopilotHookDeps = {},
): Promise<CopilotHookResult> {
  registerDefaultExternalTaskProviders(deps.env === undefined ? undefined : { env: deps.env });
  const root = asRecord(payload);
  const rawEventName =
    deps.eventName ??
    pickString(root, ['event', 'hookEventName', 'hook_event_name']) ??
    '';
  const eventNorm = rawEventName.trim().toLowerCase();
  const isPreToolUse = eventNorm === 'pretooluse';

  try {
    const env = deps.env ?? process.env;
    if (env['VIGIL_INTERNAL_CALL'] === '1') {
      return isPreToolUse ? PRE_TOOL_ALLOW_RESULT : {};
    }

    if (root === undefined) {
      return isPreToolUse ? PRE_TOOL_ALLOW_RESULT : {};
    }

    const sessionId = pickString(root, ['sessionId', 'session_id']) ?? 'unknown';
    const cwd = pickString(root, ['cwd', 'workingDirectory', 'working_directory']) ?? '';
    const toolName = pickString(root, ['toolName', 'tool_name']) ?? '';
    const rawToolArgs =
      root.toolArgs ?? root.tool_args ?? root.toolInput ?? root.tool_input ?? root.arguments;
    const toolArgs = parseToolArgsRecord(rawToolArgs);
    const nowFn = deps.now ?? (() => Date.now());
    const ts = toEpochMs(root.timestamp ?? root.ts, nowFn());
    const terminal = deps.terminal ?? captureTerminalRoutingHint();
    const sendBeacon = resolveBeaconSender(deps);

    const mappedKind = COPILOT_BEACON_EVENT_MAP[eventNorm];
    if (mappedKind !== undefined) {
      const commandSnippet = clipSnippet(
        pickString(toolArgs, ['command', 'cmd', 'script', 'shell_command', 'commandLine', 'command_line']),
      );
      const targetPath = clipSnippet(
        pickString(toolArgs, [
          'file_path',
          'filePath',
          'path',
          'targetPath',
          'target_path',
          'target_file',
          'targetFile',
          'file',
          'notebook_path',
        ]),
      );
      const toolCallId = pickString(root, ['toolCallId', 'tool_call_id', 'toolUseId', 'tool_use_id']);
      const isError =
        eventNorm === 'erroroccurred'
          ? true
          : eventNorm === 'posttooluse' && detectToolResultError(root)
            ? true
            : undefined;
      const stopReason =
        eventNorm === 'erroroccurred'
          ? 'error'
          : pickString(root, ['reason', 'stopReason', 'stop_reason']);

      const beaconEvent: BeaconEvent = {
        kind: mappedKind,
        agentType: COPILOT_HOOK_AGENT_TYPE,
        sessionId,
        ts,
        ...(cwd.length > 0 ? { cwd } : {}),
        ...(toolName.length > 0 ? { toolName } : {}),
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(commandSnippet === undefined ? {} : { commandSnippet }),
        ...(targetPath === undefined ? {} : { targetPath }),
        ...(isError === undefined ? {} : { isError }),
        ...(stopReason === undefined ? {} : { stopReason }),
        ...(terminal === undefined ? {} : { terminal }),
      };
      await sendBeacon(beaconEvent);
      if (eventNorm === 'posttooluse') {
        const isOutcomeError = detectToolResultError(root);
        const errorText = isOutcomeError ? extractCopilotPostToolErrorText(root) : undefined;
        const outcomeCommand = COPILOT_SHELL_TOOLS.has(toolName.trim().toLowerCase())
          ? pickString(toolArgs, [
              'command',
              'cmd',
              'script',
              'shell_command',
              'commandLine',
              'command_line',
            ])
          : undefined;
        runUnifiedPostToolPipeline(
          {
            agent: COPILOT_HOOK_AGENT_TYPE,
            cwd,
            sessionId,
            toolName,
            toolInput: rawToolArgs ?? toolArgs,
            ...(outcomeCommand === undefined ? {} : { command: outcomeCommand }),
            isError: isOutcomeError,
            ...(errorText === undefined ? {} : { errorText }),
            nowMs: ts,
            ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
            ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
            ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
            ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
            ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
            ...(deps.preventRunawayCommandEnabled === undefined
              ? {}
              : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
          },
          {
            fileHintsMode: 'skip',
            recordEfficiency: true,
          },
        );
      }
    }

    if (isPreToolUse) {
      // 0) 实时纠偏硬叫停 (hard_brake)：仅消费 hard_brake，绝不误吞 soft_inject
      const steeringDir =
        deps.steeringDir ??
        (deps.homeDir !== undefined ? join(deps.homeDir, '.agentpulse', 'steering') : undefined);
      const hardBrakeDirective = consumeHeadlessSteeringSync(cwd, {
        callerSessionId: sessionId,
        nowMs: nowFn(),
        modes: ['hard_brake'],
        ...(steeringDir === undefined ? {} : { steeringDir }),
      });
      if (hardBrakeDirective?.mode === 'hard_brake') {
        recordCopilotDecision(deps, {
          action: 'deny',
          ruleId: 'headless_hard_brake',
          reason: hardBrakeDirective.formattedHookMessage,
          command: toolName || 'tool',
          cwd,
        });
        return {
          stdoutJson: {
            permissionDecision: 'deny',
            permissionDecisionReason: hardBrakeDirective.formattedHookMessage,
          },
        };
      }

      const lowerToolName = toolName.trim().toLowerCase();
      const guardToolName = lowerToolName === 'apply_edits' ? 'fast_apply_edits' : toolName;
      const fileHintToolName =
        lowerToolName === 'view'
          ? 'view_file'
          : lowerToolName === 'apply_edits'
            ? 'fast_apply_edits'
            : toolName;
      const shellCommand = COPILOT_SHELL_TOOLS.has(lowerToolName)
        ? pickString(toolArgs, [
            'command',
            'cmd',
            'script',
            'shell_command',
            'commandLine',
            'command_line',
          ])
        : undefined;

      const isHeadlessSession =
        deps.isHeadless ?? isHeadlessRuntimeProcess(cwd, deps.env ?? process.env);
      const pipelineResult = runUnifiedPreToolPipeline(
        {
          agent: COPILOT_HOOK_AGENT_TYPE,
          cwd,
          sessionId,
          toolName,
          toolInput: rawToolArgs ?? toolArgs,
          ...(shellCommand === undefined ? {} : { command: shellCommand }),
          nowMs: nowFn(),
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
          ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
          ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
          ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
          ...(deps.globalPolicyPath === undefined
            ? {}
            : { globalPolicyPath: deps.globalPolicyPath }),
          ...(deps.policy === undefined ? {} : { policy: deps.policy }),
          ...(deps.env === undefined ? {} : { env: deps.env }),
          ...(deps.dangerousCommandGuardEnabled === undefined
            ? {}
            : { dangerousCommandGuardEnabled: deps.dangerousCommandGuardEnabled }),
          ...(deps.preventRepeatLargeReadEnabled === undefined
            ? {}
            : { preventRepeatLargeReadEnabled: deps.preventRepeatLargeReadEnabled }),
          ...(deps.preventRunawayCommandEnabled === undefined
            ? {}
            : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
          ...(deps.preventInteractiveHangEnabled === undefined
            ? {}
            : { preventInteractiveHangEnabled: deps.preventInteractiveHangEnabled }),
          ...(deps.secretGuardEnabled === undefined
            ? {}
            : { secretGuardEnabled: deps.secretGuardEnabled }),
          ...(deps.runtimeGuardrailHintsEnabled === undefined
            ? {}
            : { runtimeGuardrailHintsEnabled: deps.runtimeGuardrailHintsEnabled }),
          isHeadless: isHeadlessSession,
        },
        {
          fileHintsMode: 'sync',
          codeRuleToolName: guardToolName,
          fileHintToolName,
          skillToolName: guardToolName,
          checkHeadlessGit: isHeadlessSession,
          checkDangerousCommand: true,
          evaluateEfficiency: true,
        },
      );

      if (pipelineResult.decision === 'deny') {
        const denyReason = pipelineResult.blockReason ?? '命中安全拦截';
        recordCopilotDecision(deps, {
          action: 'deny',
          ruleId: pipelineResult.denyRuleId ?? 'policy_guard',
          reason: denyReason,
          command: pipelineResult.denyTarget ?? toolName,
          cwd,
        });
        return {
          stdoutJson: {
            permissionDecision: 'deny',
            permissionDecisionReason: denyReason,
          },
        };
      }

      // Copilot CLI 无交互确认弹窗：任何 confirm 门禁（commandGuards confirm / skill-gate）一律安全阻断为 deny
      if (pipelineResult.pendingConfirmations.length > 0) {
        const primary = pipelineResult.pendingConfirmations[0]!;
        const projectKey = pipelineResult.context.projectKey;
        if (primary.kind === 'skill_gate') {
          const denyReason = appendSkillRunCommandGuide(primary.reason, primary.runCommand);
          recordCopilotDecision(deps, {
            action: 'deny',
            ruleId: primary.ruleId,
            reason: denyReason,
            command: shellCommand ?? toolName,
            cwd,
          });
          recordPolicyHitBestEffort(
            {
              agent: COPILOT_HOOK_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: primary.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'deny',
              toolName: toolName || 'bash',
              target: shellCommand ?? toolName,
              ...(primary.assetId === undefined ? {} : { assetId: primary.assetId }),
            },
            deps.policyDbPath,
          );
          return {
            stdoutJson: {
              permissionDecision: 'deny',
              permissionDecisionReason: denyReason,
            },
          };
        }

        const denyReason = `${primary.reason}（Copilot CLI 无交互确认弹窗，已按安全策略拦截）`;
        recordCopilotDecision(deps, {
          action: 'deny',
          ruleId: primary.ruleId,
          reason: primary.rawReason,
          command: primary.command,
          cwd,
        });
        recordPolicyHitBestEffort(
          {
            agent: COPILOT_HOOK_AGENT_TYPE,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: primary.ruleId,
            ruleKind: primary.kind === 'security_guard' ? 'security_guard' : 'command_guard',
            decision: 'deny',
            toolName: toolName || 'bash',
            target: primary.command,
            ...(primary.assetId === undefined ? {} : { assetId: primary.assetId }),
          },
          deps.policyDbPath,
        );
        return {
          stdoutJson: {
            permissionDecision: 'deny',
            permissionDecisionReason: denyReason,
          },
        };
      }

      const combinedContext = pipelineResult.mergedAdditionalContext;
      if (combinedContext !== undefined) {
        return {
          stdoutJson: {
            permissionDecision: 'allow',
            additionalContext: combinedContext,
          },
        };
      }

      return PRE_TOOL_ALLOW_RESULT;
    }

    if (eventNorm === 'stop' || eventNorm === 'sessionend') {
      try {
        const stopResult = runImmuneShadowStopHook({
          agent: COPILOT_HOOK_AGENT_TYPE,
          sessionId,
          cwd,
          nowMs: ts,
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
          ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
          ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
        });
        if (eventNorm === 'stop' && stopResult?.softBlock !== undefined) {
          return {
            stdoutJson: {
              permissionDecision: 'deny',
              permissionDecisionReason: stopResult.softBlock.feedbackPrompt,
            },
          };
        }
      } catch {
        /* fail-open */
      }
      return {};
    }

    if (eventNorm === 'sessionstart') {
      const additionalContext = buildSessionStartContext(cwd, deps);
      if (additionalContext !== undefined) {
        return {
          stdoutJson: {
            additionalContext,
          },
        };
      }
    }

    return {};
  } catch {
    return isPreToolUse ? PRE_TOOL_ALLOW_RESULT : {};
  }
}

/**
 * 解析原始 stdin JSON 并执行 Copilot Hook 处理（最外层 fail-open 兜底，绝不抛异常）。
 */
export async function runCopilotHookFromStdin(
  rawStdin: string,
  deps: CopilotHookDeps = {},
): Promise<CopilotHookResult> {
  const isPreToolUse = deps.eventName?.trim().toLowerCase() === 'pretooluse';
  try {
    const trimmed = rawStdin.trim();
    const payload: unknown = trimmed.length > 0 ? JSON.parse(trimmed) : {};
    return await handleCopilotHook(payload, deps);
  } catch {
    return isPreToolUse ? PRE_TOOL_ALLOW_RESULT : {};
  }
}
