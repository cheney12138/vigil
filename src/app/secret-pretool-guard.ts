// ============================================================================
// Secret Write & Exfiltration PreToolUse Guard (<3ms, Synchronous, Fail-Open)
//
// 将纯领域凭据防写入 & 防外泄内核（`src/domain/secret-guard.ts`）物理接入多宿主 Hook：
// 1. 写/改文件（Write / Edit / MultiEdit / write_file / edit_file / apply_edits / apply_patch 等）：
//    扫描新增内容是否包含硬编码真实密钥或私钥，命中直接物理阻断 (`secret_write_guard`)；
// 2. Shell 命令：
//    扫描 SSH 私钥 / AWS credentials / Keychain 提取或凭据网络外发 (`secret_exfil_guard`)，
//    无头场景直接 `deny` 并记录 `policy_hits`，交互场景返回 `confirm` 交由灵动岛确认。
//
// 约束：全程同步 <3ms、严格 fail-open（任何 I/O 或解析异常绝不阻断宿主 Hook）。
// ============================================================================

import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';

import {
  evaluateSecretExfilCommand,
  evaluateSecretWriteContent,
} from '../domain/secret-guard.js';
import {
  extractShellRedirections,
  isEphemeralTempPath,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from '../domain/shell-command-utils.js';
import {
  isHeadlessRuntimeProcess,
  isSecretGuardEnabledSync,
} from '../adapters/headless-steering/fs-steering-store.js';
import { resolveCanonicalProjectRootSync } from '../adapters/managed-artifacts/paths.js';
import {
  recordPolicyHitBestEffort,
  type PolicyHitRecordInput,
} from '../adapters/smartflow/policy-hit-recorder.js';
import { EFFICIENCY_SHELL_TOOL_NAMES } from './efficiency-pretool-guard.js';
import {
  extractMutatedFilesFromToolInput,
  isFileMutationToolName,
} from './policy-pretool-guard.js';

export interface SecretPreToolGuardInput {
  readonly agent: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly commandOverride?: string;
  readonly isHeadless?: boolean;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly policyDbPath?: string;
  readonly secretGuardEnabled?: boolean;
}

export interface SecretPreToolGuardResult {
  readonly decision: 'allow' | 'deny' | 'confirm';
  readonly ruleId?: 'secret_write_guard' | 'secret_exfil_guard';
  readonly reason?: string;
  readonly targetEncoded?: string;
}

const ALLOW_RESULT: SecretPreToolGuardResult = Object.freeze({
  decision: 'allow',
});

const SECURITY_GUARD_HIT_KIND: PolicyHitRecordInput['ruleKind'] = 'security_guard';

const COMMAND_KEYS: readonly string[] = [
  'command',
  'cmd',
  'CommandLine',
  'commandLine',
  'command_line',
  'script',
  'shell_command',
];

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function pickNonEmptyString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractAddedLinesDiff(newText: string, oldText: string | undefined): readonly string[] {
  const newLines = newText.split(/\r?\n/u);
  if (oldText === undefined || oldText.length === 0) {
    return newLines;
  }
  const oldCounts = new Map<string, number>();
  for (const line of oldText.split(/\r?\n/u)) {
    oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of newLines) {
    const count = oldCounts.get(line) ?? 0;
    if (count > 0) {
      oldCounts.set(line, count - 1);
    } else {
      added.push(line);
    }
  }
  return added;
}

const MAX_DISK_DIFF_BYTES = 2 * 1024 * 1024;

function isFullFileOverwriteInput(toolName: string, toolInput: unknown): boolean {
  const lower = toolName.trim().toLowerCase();
  if (lower === 'apply_patch' || lower === 'patch_file') {
    return false;
  }
  const obj = asPlainObject(toolInput);
  if (obj === undefined) return false;
  if (
    typeof obj['input'] === 'string' ||
    typeof obj['patch'] === 'string' ||
    typeof obj['diff'] === 'string' ||
    typeof obj['old_string'] === 'string' ||
    typeof obj['oldString'] === 'string' ||
    typeof obj['old_content'] === 'string' ||
    typeof obj['oldContent'] === 'string' ||
    typeof obj['Target'] === 'string' ||
    Array.isArray(obj['edits']) ||
    Array.isArray(obj['Edits']) ||
    Array.isArray(obj['ReplacementChunks'])
  ) {
    return false;
  }
  return true;
}

function tryReadExistingFileForDiff(filePath: string, cwd: string | undefined): string | undefined {
  try {
    const resolved = isAbsolute(filePath)
      ? filePath
      : cwd !== undefined && cwd.trim().length > 0
        ? resolve(cwd, filePath)
        : undefined;
    if (resolved === undefined) return undefined;
    const st = statSync(resolved);
    if (!st.isFile() || st.size > MAX_DISK_DIFF_BYTES) return undefined;
    return readFileSync(resolved, 'utf8');
  } catch {
    return undefined;
  }
}

function extractFallbackNewContentLines(toolInput: unknown): readonly string[] | undefined {
  const obj = asPlainObject(toolInput);
  if (obj === undefined) return undefined;
  const newContent = obj['newContent'];
  if (typeof newContent !== 'string' || newContent.length === 0) {
    return undefined;
  }
  const oldContent = typeof obj['oldContent'] === 'string' ? obj['oldContent'] : undefined;
  return extractAddedLinesDiff(newContent, oldContent);
}

function resolveProjectKey(cwd: string | undefined): string | undefined {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length === 0) return undefined;
  try {
    const root = resolveCanonicalProjectRootSync(cleanCwd);
    const base = basename(root || cleanCwd);
    return base.length > 0 ? base : undefined;
  } catch {
    const base = basename(cleanCwd);
    return base.length > 0 ? base : undefined;
  }
}

function extractShellCommand(toolInput: unknown, commandOverride?: string): string | undefined {
  if (typeof commandOverride === 'string' && commandOverride.trim().length > 0) {
    return commandOverride.trim();
  }
  const obj = asPlainObject(toolInput);
  return pickNonEmptyString(obj, COMMAND_KEYS);
}

function extractShellWritePayloads(
  command: string,
): readonly { readonly filePath: string; readonly addedLines: readonly string[] }[] {
  const results: Array<{ readonly filePath: string; readonly addedLines: readonly string[] }> = [];

  // 1) Extract heredoc bodies paired with their header write targets (`cat <<EOF > file`, `tee file <<EOF`)
  if (command.includes('<<')) {
    const lines = command.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const heredocMatch = /<<(-?)\s*(?:\\([A-Za-z0-9_.-]+)|(['"]?)([A-Za-z0-9_.-]+)\3)/u.exec(line);
      if (heredocMatch === null) {
        i += 1;
        continue;
      }
      const stripTabs = heredocMatch[1] === '-';
      const delimiter = heredocMatch[2] ?? heredocMatch[4]!;
      let endIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidate = stripTabs ? lines[j]!.replace(/^\t+/u, '') : lines[j]!;
        if (candidate === delimiter) {
          endIdx = j;
          break;
        }
      }
      if (endIdx < 0) {
        i += 1;
        continue;
      }
      const bodyLines = lines.slice(i + 1, endIdx);
      const targets: string[] = [];
      for (const stmt of splitShellStatements(line)) {
        for (const pipeSeg of splitShellPipeSegments(stmt)) {
          const rawTokens = tokenizeShellSegment(pipeSeg);
          const redir = extractShellRedirections(rawTokens);
          for (const target of redir.writeTargets) {
            if (!isEphemeralTempPath(target)) {
              targets.push(target);
            }
          }
          const unwrapped = unwrapCommandPrefix(redir.cleanTokens);
          if (unwrapped.innerTokens.length > 0 && shellCommandBasename(unwrapped.innerTokens[0]!.text) === 'tee') {
            for (const arg of unwrapped.innerTokens.slice(1)) {
              if (!arg.text.startsWith('-') && arg.text.length > 0 && !isEphemeralTempPath(arg.text)) {
                targets.push(arg.text);
              }
            }
          }
        }
      }
      for (const target of targets) {
        results.push({ filePath: target, addedLines: bodyLines });
      }
      i = endIdx + 1;
    }
  }

  // 2) Scan `echo ... > file`, `printf ... > file`, and `echo/printf ... | tee file`
  for (const stmt of splitShellStatements(command)) {
    const pipeSegs = splitShellPipeSegments(stmt);
    let carriedLiteralLines: string[] = [];
    for (const pipeSeg of pipeSegs) {
      const rawTokens = tokenizeShellSegment(pipeSeg);
      const redir = extractShellRedirections(rawTokens);
      const unwrapped = unwrapCommandPrefix(redir.cleanTokens);
      const bin =
        unwrapped.innerTokens.length > 0
          ? shellCommandBasename(unwrapped.innerTokens[0]!.text).toLowerCase()
          : '';
      const args = unwrapped.innerTokens.slice(1).map((t) => t.text);

      if (bin === 'echo' || bin === 'printf') {
        const filteredArgs = bin === 'echo'
          ? args.filter((a, idx) => !(idx === 0 && /^-[neE]+$/u.test(a)))
          : args;
        const payloadLines = filteredArgs.join(' ').split(/\r?\n/u);
        const nonTempTargets = redir.writeTargets.filter((t) => !isEphemeralTempPath(t));
        for (const target of nonTempTargets) {
          results.push({ filePath: target, addedLines: payloadLines });
        }
        carriedLiteralLines = payloadLines;
      } else if (bin === 'tee') {
        const teeTargets = [
          ...args.filter((a) => !a.startsWith('-') && a.length > 0),
          ...redir.writeTargets,
        ].filter((t) => !isEphemeralTempPath(t));
        if (carriedLiteralLines.length > 0) {
          for (const target of teeTargets) {
            results.push({ filePath: target, addedLines: carriedLiteralLines });
          }
        }
      } else {
        carriedLiteralLines = [];
      }
    }
  }

  return results;
}

/**
 * 同步评估凭据防写入 & 防外泄安全门禁（<3ms，严格 fail-open）。
 */
export function evaluateSecretPreToolGuard(
  input: SecretPreToolGuardInput,
): SecretPreToolGuardResult {
  try {
    const enabled =
      input.secretGuardEnabled ??
      isSecretGuardEnabledSync(input.homeDir, input.guardConfigPath);
    if (!enabled) {
      return ALLOW_RESULT;
    }

    const lowerTool = input.toolName.trim().toLowerCase();
    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();
    const projectKey = resolveProjectKey(input.cwd);

    // 1) 写/改文件分支
    const mutatedFiles = extractMutatedFilesFromToolInput(
      input.toolName,
      input.toolInput,
      input.cwd,
    );
    if (isFileMutationToolName(input.toolName) || mutatedFiles.length > 0) {
      const fallbackLines = extractFallbackNewContentLines(input.toolInput);
      const canDiskDiff = isFullFileOverwriteInput(input.toolName, input.toolInput);
      for (const entry of mutatedFiles) {
        let addedLines: readonly string[];
        if (entry.content !== undefined && entry.content.length > 0) {
          const existingContent = canDiskDiff
            ? tryReadExistingFileForDiff(entry.path, input.cwd)
            : undefined;
          addedLines = extractAddedLinesDiff(entry.content, existingContent);
        } else {
          addedLines = fallbackLines ?? [];
        }
        if (addedLines.length === 0) {
          continue;
        }
        const writeDecision = evaluateSecretWriteContent({
          filePath: entry.path,
          addedLines,
        });
        if (writeDecision.decision === 'deny') {
          recordPolicyHitBestEffort(
            {
              agent: input.agent,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: 'secret_write_guard',
              ruleKind: SECURITY_GUARD_HIT_KIND,
              decision: 'deny',
              toolName: input.toolName,
              ...(writeDecision.targetEncoded === undefined
                ? {}
                : { target: writeDecision.targetEncoded }),
              timestamp: nowMs,
            },
            input.policyDbPath,
          );
          return {
            decision: 'deny',
            ruleId: 'secret_write_guard',
            ...(writeDecision.reason === undefined ? {} : { reason: writeDecision.reason }),
            ...(writeDecision.targetEncoded === undefined
              ? {}
              : { targetEncoded: writeDecision.targetEncoded }),
          };
        }
      }
      if (input.commandOverride === undefined && !EFFICIENCY_SHELL_TOOL_NAMES.has(lowerTool)) {
        return ALLOW_RESULT;
      }
    }

    // 2) Shell 命令分支
    if (EFFICIENCY_SHELL_TOOL_NAMES.has(lowerTool) || input.commandOverride !== undefined) {
      const command = extractShellCommand(input.toolInput, input.commandOverride);
      if (command === undefined || command.length === 0) {
        return ALLOW_RESULT;
      }

      const isHeadless = input.isHeadless ?? isHeadlessRuntimeProcess(input.cwd);
      // 2A) Shell literal secret writes (`echo "sk-..." > src/key.ts`, `cat <<EOF > file`, `... | tee file`)
      const shellWrites = extractShellWritePayloads(command);
      for (const writeEntry of shellWrites) {
        const writeDecision = evaluateSecretWriteContent(writeEntry);
        if (writeDecision.decision === 'deny') {
          recordPolicyHitBestEffort(
            {
              agent: input.agent,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: 'secret_write_guard',
              ruleKind: SECURITY_GUARD_HIT_KIND,
              decision: 'deny',
              toolName: input.toolName,
              ...(writeDecision.targetEncoded === undefined
                ? {}
                : { target: writeDecision.targetEncoded }),
              timestamp: nowMs,
            },
            input.policyDbPath,
          );
          return {
            decision: 'deny',
            ruleId: 'secret_write_guard',
            ...(writeDecision.reason === undefined ? {} : { reason: writeDecision.reason }),
            ...(writeDecision.targetEncoded === undefined
              ? {}
              : { targetEncoded: writeDecision.targetEncoded }),
          };
        }
      }

      const exfilDecision = evaluateSecretExfilCommand(command, { isHeadless });
      if (exfilDecision.decision === 'deny') {
        recordPolicyHitBestEffort(
          {
            agent: input.agent,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: 'secret_exfil_guard',
            ruleKind: SECURITY_GUARD_HIT_KIND,
            decision: 'deny',
            toolName: input.toolName,
            ...(exfilDecision.targetEncoded === undefined
              ? {}
              : { target: exfilDecision.targetEncoded }),
            timestamp: nowMs,
          },
          input.policyDbPath,
        );
        return {
          decision: 'deny',
          ruleId: 'secret_exfil_guard',
          ...(exfilDecision.reason === undefined ? {} : { reason: exfilDecision.reason }),
          ...(exfilDecision.targetEncoded === undefined
            ? {}
            : { targetEncoded: exfilDecision.targetEncoded }),
        };
      }
      if (exfilDecision.decision === 'confirm') {
        return {
          decision: 'confirm',
          ruleId: 'secret_exfil_guard',
          ...(exfilDecision.reason === undefined ? {} : { reason: exfilDecision.reason }),
          ...(exfilDecision.targetEncoded === undefined
            ? {}
            : { targetEncoded: exfilDecision.targetEncoded }),
        };
      }
    }

    return ALLOW_RESULT;
  } catch {
    return ALLOW_RESULT;
  }
}
