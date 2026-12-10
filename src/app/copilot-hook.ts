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
import { basename, join } from 'node:path';

import {
  evaluateCommandGuards,
  type AgentPulsePolicy,
} from '@agentpulse/policy';

import { consumeHeadlessSteeringSync } from '../adapters/headless-steering/fs-steering-store.js';
import { defaultSocketPath } from '../adapters/ipc/index.js';
import { buildPrivateProjectHandbookHintSync } from '../adapters/managed-artifacts/fs-handbook-store.js';
import { formatDisplayPath, vigilProjectPolicyPath } from '../adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../adapters/policy/fs-policy-loader.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import { FileTraceRecorder } from '../adapters/trace-recorder/index.js';
import type {
  BeaconEvent,
  BeaconEventKind,
  TerminalRoutingHint,
  TraceRecorderPort,
} from '../ports/index.js';
import { defaultCliDistPath } from './agy-hook.js';
import { formatCommandGuardReason } from './guard-config.js';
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
import { evaluateFileMutationPreToolGuard } from './policy-pretool-guard.js';
import {
  evaluateEfficiencyPreToolGuard,
  recordEfficiencyToolOutcomeSync,
} from './efficiency-pretool-guard.js';
import { captureTerminalRoutingHint } from './terminal-env.js';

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
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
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
        recordEfficiencyToolOutcomeSync({
          sessionId,
          cwd,
          toolName,
          toolInput: rawToolArgs ?? toolArgs,
          isError: detectToolResultError(root),
          nowMs: ts,
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
          ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
          ...(deps.preventRunawayCommandEnabled === undefined
            ? {}
            : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
        });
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

      // 1) File-mutation physical guard (protectPath / forbidPattern)
      const fileGuardResult = evaluateFileMutationPreToolGuard({
        cwd,
        toolName,
        toolInput: rawToolArgs ?? toolArgs,
        agent: COPILOT_HOOK_AGENT_TYPE,
        ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
        ...(deps.policy === undefined ? {} : { policy: deps.policy }),
        ...(deps.globalPolicyPath === undefined
          ? {}
          : { globalPolicyPath: deps.globalPolicyPath }),
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
      });

      if (fileGuardResult.decision === 'deny') {
        const primaryViolation = fileGuardResult.violations[0];
        const reason = fileGuardResult.reason ?? primaryViolation?.reason ?? '命中代码红线拦截';
        recordCopilotDecision(deps, {
          action: 'deny',
          ruleId: primaryViolation?.ruleId ?? 'code-rule',
          reason,
          command: primaryViolation?.filePath ?? toolName,
          cwd,
        });
        return {
          stdoutJson: {
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        };
      }

      // 2) Command guard (bash / shell / powershell / run_command)
      let explicitCommandGuardMatched = false;
      let shellCommand: string | undefined;
      if (COPILOT_SHELL_TOOLS.has(toolName.trim().toLowerCase())) {
        const command = pickString(toolArgs, [
          'command',
          'cmd',
          'script',
          'shell_command',
          'commandLine',
          'command_line',
        ]);
        shellCommand = command;
        if (command !== undefined) {
          const policy =
            deps.policy ??
            loadMergedPolicySync(cwd, deps.globalPolicyPath, {
              ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
              ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
            });
          const guardHit = evaluateCommandGuards(command, policy);
          if (guardHit !== undefined) {
            explicitCommandGuardMatched = true;
            if (guardHit.rule.action === 'deny') {
              const denyReason = formatCommandGuardReason(guardHit.rule, 'deny');
              recordCopilotDecision(deps, {
                action: 'deny',
                ruleId: guardHit.rule.id,
                reason: guardHit.rule.reason,
                command,
                cwd,
              });
              recordPolicyHitBestEffort(
                {
                  agent: COPILOT_HOOK_AGENT_TYPE,
                  ...(cwd ? { projectKey: basename(cwd) } : {}),
                  ruleId: guardHit.rule.id,
                  ruleKind: 'command_guard',
                  decision: 'deny',
                  toolName: toolName || 'bash',
                  target: command,
                  ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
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

            // Copilot PreToolUse 无交互式 confirm 弹窗，命中非 deny 门禁时静态放行并记录 allow
            recordPolicyHitBestEffort(
              {
                agent: COPILOT_HOOK_AGENT_TYPE,
                ...(cwd ? { projectKey: basename(cwd) } : {}),
                ruleId: guardHit.rule.id,
                ruleKind: 'command_guard',
                decision: 'allow',
                toolName: toolName || 'bash',
                target: command,
                ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
              },
              deps.policyDbPath,
            );
          }
        }
      }

      if (!explicitCommandGuardMatched) {
        const efficiencyResult = evaluateEfficiencyPreToolGuard({
          agent: COPILOT_HOOK_AGENT_TYPE,
          sessionId,
          cwd,
          toolName,
          toolInput: rawToolArgs ?? toolArgs,
          ...(shellCommand === undefined ? {} : { commandOverride: shellCommand }),
          nowMs: nowFn(),
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
          ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
          ...(deps.policyDbPath === undefined ? {} : { policyDbPath: deps.policyDbPath }),
          ...(deps.preventRepeatLargeReadEnabled === undefined
            ? {}
            : { preventRepeatLargeReadEnabled: deps.preventRepeatLargeReadEnabled }),
          ...(deps.preventRunawayCommandEnabled === undefined
            ? {}
            : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
        });
        if (efficiencyResult.decision === 'deny' && efficiencyResult.reason !== undefined) {
          recordCopilotDecision(deps, {
            action: 'deny',
            ruleId: efficiencyResult.ruleId ?? 'efficiency_guard',
            reason: efficiencyResult.reason,
            command: efficiencyResult.targetEncoded ?? toolName,
            cwd,
          });
          return {
            stdoutJson: {
              permissionDecision: 'deny',
              permissionDecisionReason: efficiencyResult.reason,
            },
          };
        }
      }

      return PRE_TOOL_ALLOW_RESULT;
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
