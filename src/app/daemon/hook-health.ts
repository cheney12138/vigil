// ============================================================================
// 第三方 Hook 健康度只读巡检（Hook Health Diagnostics）
//
// 严格只读（never writes / never modifies third-party configs）：
// - 扫描宿主的 Hook 配置文件（AGY hooks.json、Claude settings.json、Codex hooks.json 等）；
// - 跳过 Vigil 自身注册的条目；
// - 识别两类风险：
//   1. `broken_binary`：第三方 Hook 指向的本地可执行文件/脚本已不存在（如残留的 codeisland-bridge）；
//   2. `coexisting_hook`：宿主同时挂载了正常存在的第三方交互/阻塞式 Hook（PreToolUse 等）。
// ============================================================================

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type {
  ManagedAgentSourceId,
  ThirdPartyHookIssue,
  ThirdPartyHookIssueKind,
} from '../../ports/index.js';
import { parseJsoncObject } from '../config-file-editor.js';

export interface InspectThirdPartyHooksInput {
  readonly sourceId: ManagedAgentSourceId;
  readonly configPath: string;
  readonly homeDir?: string;
  readonly existsFn?: (path: string) => boolean;
}

const INTERACTIVE_EVENT_NAMES_LOWER: ReadonlySet<string> = new Set([
  'pretooluse',
  'permissionrequest',
  'askuserquestion',
  'before_tool_call',
]);

const KNOWN_HOOK_EVENT_NAMES_LOWER: ReadonlySet<string> = new Set([
  'pretooluse',
  'posttooluse',
  'posttoolusefailure',
  'permissionrequest',
  'askuserquestion',
  'userpromptsubmit',
  'userpromptsubmitted',
  'notification',
  'stop',
  'subagentstop',
  'subagentstart',
  'precompact',
  'sessionstart',
  'sessionend',
  'erroroccurred',
  'teammateidle',
  'taskcompleted',
  'configchange',
  'worktreecreate',
  'worktreeremove',
  'instructionsloaded',
  'elicitation',
  'elicitationresult',
  'before_tool_call',
  'after_tool_call',
]);

const SHELL_RUNNERS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const SCRIPT_RUNNERS: ReadonlySet<string> = new Set([
  'node',
  'nodejs',
  'python',
  'python3',
  'tsx',
  'ts-node',
  'bun',
  'deno',
  'ruby',
  'perl',
  'php',
]);

const FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-m',
  '-r',
  '--require',
  '--import',
  '-c',
]);

const GENERIC_FILENAMES: ReadonlySet<string> = new Set([
  'index.js',
  'index.ts',
  'index.mjs',
  'index.cjs',
  'main.py',
  'main.sh',
  'hook.sh',
  'hook.js',
  'hook.py',
  'run.sh',
  'bridge',
  'cli.js',
  'cli.mjs',
  'start.sh',
]);

const GENERIC_DOT_DIRS: ReadonlySet<string> = new Set([
  '.local',
  '.config',
  '.cache',
  '.bin',
  '.claude',
  '.codex',
  '.dsh',
  '.workbuddy',
  '.copilot',
  '.gemini',
  '.agentpulse',
]);

const GENERIC_PARENT_DIRS: ReadonlySet<string> = new Set([
  'bin',
  'hooks',
  'scripts',
  'dist',
  'build',
  'src',
  'lib',
  'usr',
  'local',
  'opt',
  'tmp',
]);

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isVigilCommand(command: string): boolean {
  if (/\bhook\s+(?:agy|pre-tool|claude|codex|dsh|workbuddy|copilot)\b/iu.test(command)) {
    return true;
  }
  if (/\b(?:vigil-(?:claude|codex|dsh|workbuddy|copilot|agy)-hook|copilot-hook)\b/iu.test(command)) {
    return true;
  }

  const tokens = tokenizeShellCommand(command);
  for (const token of tokens) {
    const normalized = token.replace(/\\/gu, '/');
    const base = basename(normalized).toLowerCase();
    if (
      base === 'vigil' ||
      base === 'agent-pulse' ||
      base.startsWith('vigil-') ||
      base.startsWith('vigil.') ||
      base.startsWith('agent-pulse-') ||
      base.startsWith('agent-pulse.')
    ) {
      return true;
    }
    const segments = normalized.split('/');
    for (const segment of segments) {
      const segLower = segment.toLowerCase();
      if (segLower === 'vigil' || segLower === 'agent-pulse') {
        return true;
      }
    }
  }
  return false;
}

function extractCommandsFromEventEntries(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  const commands: string[] = [];

  for (const entry of entries) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (trimmed.length > 0) commands.push(trimmed);
      continue;
    }

    const entryObj = asPlainObject(entry);
    if (entryObj === undefined) continue;

    if (typeof entryObj.command === 'string') {
      const entryType = entryObj.type;
      if (entryType === undefined || entryType === 'command') {
        const trimmed = entryObj.command.trim();
        if (trimmed.length > 0) commands.push(trimmed);
      }
    }

    if (Array.isArray(entryObj.hooks)) {
      for (const nested of entryObj.hooks) {
        if (typeof nested === 'string') {
          const trimmed = nested.trim();
          if (trimmed.length > 0) commands.push(trimmed);
          continue;
        }
        const nestedObj = asPlainObject(nested);
        if (nestedObj === undefined) continue;
        const nestedType = nestedObj.type;
        if (
          (nestedType === undefined || nestedType === 'command') &&
          typeof nestedObj.command === 'string'
        ) {
          const trimmed = nestedObj.command.trim();
          if (trimmed.length > 0) commands.push(trimmed);
        }
      }
    }
  }

  return commands;
}

/**
 * 轻量 shell 词法切分：支持单引号、双引号（含常见反斜杠转义）及引号外反斜杠转义。
 */
function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < command.length) {
    const ch = command[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 2;
          continue;
        }
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (/\s/u.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      i += 1;
      continue;
    }

    inToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1]!;
      i += 2;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function isEnvAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=.*/u.test(token);
}

function isExplicitPath(token: string): boolean {
  return token.startsWith('/') || token.startsWith('~/') || token.startsWith('./');
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath.startsWith('~/')) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function normalizeRunnerBase(token: string): string {
  const normalized = token.replace(/\\/gu, '/');
  const base = basename(normalized).toLowerCase();
  if (/^python(?:\d+(?:\.\d+)*)?$/u.test(base)) return 'python';
  if (/^node(?:\d+)?$/u.test(base)) return 'node';
  return base;
}

function isShellInlineCommandFlag(token: string): boolean {
  return /^-[A-Za-z]*c[A-Za-z]*$/u.test(token);
}

function extractExplicitCandidatePaths(
  command: string,
  homeDir: string,
  depth = 0,
): string[] {
  if (depth > 2) return [];
  const rawTokens = tokenizeShellCommand(command);
  let idx = 0;
  while (idx < rawTokens.length && isEnvAssignmentToken(rawTokens[idx]!)) {
    idx += 1;
  }
  if (idx >= rawTokens.length) return [];

  const tokens = rawTokens.slice(idx);
  const head = tokens[0]!;
  const headBase = normalizeRunnerBase(head);

  if (headBase === 'env') {
    const rest: string[] = [];
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (tok === '-S' || tok === '--split-string') {
        if (j + 1 < tokens.length) {
          return extractExplicitCandidatePaths(tokens[j + 1]!, homeDir, depth + 1);
        }
        return [];
      }
      if (tok.startsWith('-') || isEnvAssignmentToken(tok)) {
        if (tok === '-u' || tok === '--unset') j += 2;
        else j += 1;
        continue;
      }
      rest.push(...tokens.slice(j));
      break;
    }
    const candidates: string[] = [];
    if (isExplicitPath(head)) {
      candidates.push(expandHomePath(head, homeDir));
    }
    if (rest.length > 0) {
      const innerCmd = rest.map((t) => (/\s/u.test(t) ? `"${t}"` : t)).join(' ');
      candidates.push(...extractExplicitCandidatePaths(innerCmd, homeDir, depth + 1));
    }
    return candidates;
  }

  const candidates: string[] = [];
  if (isExplicitPath(head)) {
    candidates.push(expandHomePath(head, homeDir));
  }

  if (SHELL_RUNNERS.has(headBase)) {
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (isShellInlineCommandFlag(tok)) {
        if (j + 1 < tokens.length) {
          const innerTokens = tokenizeShellCommand(tokens[j + 1]!);
          let k = 0;
          while (k < innerTokens.length && isEnvAssignmentToken(innerTokens[k]!)) {
            k += 1;
          }
          const innerHead = innerTokens[k];
          if (innerHead !== undefined && isExplicitPath(innerHead)) {
            candidates.push(expandHomePath(innerHead, homeDir));
          } else if (innerHead !== undefined) {
            const innerBase = normalizeRunnerBase(innerHead);
            if (SCRIPT_RUNNERS.has(innerBase) || SHELL_RUNNERS.has(innerBase) || innerBase === 'env') {
              candidates.push(...extractExplicitCandidatePaths(tokens[j + 1]!, homeDir, depth + 1));
            }
          }
        }
        return candidates;
      }
      if (tok.startsWith('-')) {
        j += 1;
        continue;
      }
      if (isExplicitPath(tok)) {
        candidates.push(expandHomePath(tok, homeDir));
      }
      break;
    }
    return candidates;
  }

  if (SCRIPT_RUNNERS.has(headBase)) {
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (tok === '--') {
        if (j + 1 < tokens.length && isExplicitPath(tokens[j + 1]!)) {
          candidates.push(expandHomePath(tokens[j + 1]!, homeDir));
        }
        break;
      }
      if (tok.startsWith('-')) {
        const flagName = tok.split('=')[0]!;
        if (FLAGS_WITH_VALUE.has(flagName) && !tok.includes('=')) {
          if (flagName === '-e' || flagName === '--eval' || flagName === '-c' || flagName === '-m') {
            return candidates;
          }
          j += 2;
          continue;
        }
        j += 1;
        continue;
      }
      if (isExplicitPath(tok)) {
        candidates.push(expandHomePath(tok, homeDir));
      }
      break;
    }
  }

  return candidates;
}

function deriveHookDisplayName(
  command: string,
  candidatePaths: readonly string[],
  homeDir: string,
  explicitName?: string,
): string {
  if (explicitName !== undefined && explicitName.trim().length > 0) {
    return explicitName.trim();
  }

  const targetPath = candidatePaths.at(-1);
  if (targetPath !== undefined) {
    const normalized = targetPath.replace(/\\/gu, '/');
    const file = basename(normalized);
    const parent = basename(dirname(normalized));
    const grandParent = basename(dirname(dirname(normalized)));

    if (parent.startsWith('.') && !GENERIC_DOT_DIRS.has(parent) && parent !== '.' && parent !== '..') {
      return parent.slice(1);
    }
    if (
      grandParent.startsWith('.') &&
      !GENERIC_DOT_DIRS.has(grandParent) &&
      grandParent !== '.' &&
      grandParent !== '..' &&
      (GENERIC_PARENT_DIRS.has(parent) || GENERIC_FILENAMES.has(file))
    ) {
      return grandParent.slice(1);
    }
    if (GENERIC_FILENAMES.has(file) && parent.length > 0 && parent !== '/' && !GENERIC_PARENT_DIRS.has(parent)) {
      return parent.startsWith('.') ? parent.slice(1) : parent;
    }
    if (file.length > 0) {
      return file;
    }
  }

  const rawTokens = tokenizeShellCommand(command);
  let idx = 0;
  while (idx < rawTokens.length && isEnvAssignmentToken(rawTokens[idx]!)) {
    idx += 1;
  }
  const head = rawTokens[idx];
  if (head === undefined) return 'third-party';
  const expanded = expandHomePath(head, homeDir);
  const headBase = basename(expanded.replace(/\\/gu, '/'));
  if ((headBase === 'npx' || headBase === 'bunx' || headBase === 'uvx') && rawTokens[idx + 1] !== undefined) {
    for (let j = idx + 1; j < rawTokens.length; j += 1) {
      const tok = rawTokens[j]!;
      if (!tok.startsWith('-')) return tok;
    }
  }
  return headBase || 'third-party';
}

interface RawFinding {
  readonly kind: ThirdPartyHookIssueKind;
  readonly name: string;
  readonly eventName: string;
  readonly missingPath?: string;
}

function collectHookFindingsFromEventMap(
  eventMap: Record<string, unknown>,
  options: {
    readonly homeDir: string;
    readonly existsFn: (path: string) => boolean;
    readonly providerName?: string;
    readonly requireKnownEventKey?: boolean;
  },
): RawFinding[] {
  const findings: RawFinding[] = [];

  for (const [eventName, rawEntries] of Object.entries(eventMap)) {
    if (!Array.isArray(rawEntries)) continue;
    const eventLower = eventName.trim().toLowerCase();
    if (options.requireKnownEventKey === true && !KNOWN_HOOK_EVENT_NAMES_LOWER.has(eventLower)) {
      continue;
    }

    const commands = extractCommandsFromEventEntries(rawEntries);
    for (const command of commands) {
      if (isVigilCommand(command)) continue;

      const candidatePaths = extractExplicitCandidatePaths(command, options.homeDir);
      const missingPath = candidatePaths.find((candidate) => !options.existsFn(candidate));
      const name = deriveHookDisplayName(
        command,
        candidatePaths,
        options.homeDir,
        options.providerName,
      );

      if (missingPath !== undefined) {
        findings.push({
          kind: 'broken_binary',
          name,
          eventName,
          missingPath,
        });
      } else if (INTERACTIVE_EVENT_NAMES_LOWER.has(eventLower)) {
        findings.push({
          kind: 'coexisting_hook',
          name,
          eventName,
        });
      }
    }
  }

  return findings;
}

function mergeAndPrioritizeFindings(findings: readonly RawFinding[]): ThirdPartyHookIssue[] {
  const brokenByName = new Map<string, { missingPath: string; events: string[] }>();
  const coexistingByName = new Map<string, { events: string[] }>();

  for (const item of findings) {
    if (item.kind === 'broken_binary' && item.missingPath !== undefined) {
      const existing = brokenByName.get(item.name);
      if (existing === undefined) {
        brokenByName.set(item.name, {
          missingPath: item.missingPath,
          events: [item.eventName],
        });
      } else if (!existing.events.includes(item.eventName)) {
        existing.events.push(item.eventName);
      }
    } else if (item.kind === 'coexisting_hook') {
      const existing = coexistingByName.get(item.name);
      if (existing === undefined) {
        coexistingByName.set(item.name, {
          events: [item.eventName],
        });
      } else if (!existing.events.includes(item.eventName)) {
        existing.events.push(item.eventName);
      }
    }
  }

  const issues: ThirdPartyHookIssue[] = [];

  for (const [name, entry] of brokenByName.entries()) {
    issues.push({
      kind: 'broken_binary',
      name,
      missingPath: entry.missingPath,
      events: entry.events,
      message: `第三方 Hook（${name}）目标程序已不存在，会阻断 Agent 工具调用`,
    });
  }

  for (const [name, entry] of coexistingByName.entries()) {
    if (brokenByName.has(name)) continue;
    issues.push({
      kind: 'coexisting_hook',
      name,
      events: entry.events,
      message: `同宿主还挂载了第三方 Hook（${name}），可能出现重复弹窗或串行拦截`,
    });
  }

  return issues;
}

/**
 * 严格只读检查宿主 Hook 配置中是否存在第三方失效/共存 Hook。
 * 任何文件不存在、权限不足或语法损坏均静默返回 `[]`，永不抛异常。
 */
export function inspectThirdPartyHooksSync(
  input: InspectThirdPartyHooksInput,
): ThirdPartyHookIssue[] {
  try {
    if (input.sourceId === 'pi') {
      return [];
    }

    const homeDir = input.homeDir ?? homedir();
    const existsFn = input.existsFn ?? existsSync;
    const raw = readFileSync(input.configPath, 'utf8');
    if (raw.trim().length === 0) {
      return [];
    }

    const parsed = parseJsoncObject(raw, input.configPath);
    const findings: RawFinding[] = [];

    if (input.sourceId === 'antigravity') {
      for (const [providerKey, providerVal] of Object.entries(parsed)) {
        if (providerKey === 'agent-pulse') continue;
        const eventMap = asPlainObject(providerVal);
        if (eventMap === undefined) continue;
        findings.push(
          ...collectHookFindingsFromEventMap(eventMap, {
            homeDir,
            existsFn,
            providerName: providerKey,
          }),
        );
      }
      return mergeAndPrioritizeFindings(findings);
    }

    if (parsed.hooks !== undefined) {
      const hooksMap = asPlainObject(parsed.hooks);
      if (hooksMap === undefined) return [];
      findings.push(
        ...collectHookFindingsFromEventMap(hooksMap, {
          homeDir,
          existsFn,
        }),
      );
      return mergeAndPrioritizeFindings(findings);
    }

    findings.push(
      ...collectHookFindingsFromEventMap(parsed, {
        homeDir,
        existsFn,
        requireKnownEventKey: true,
      }),
    );
    return mergeAndPrioritizeFindings(findings);
  } catch {
    return [];
  }
}
