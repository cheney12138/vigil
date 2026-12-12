// ============================================================================
// 第三方 Hook 健康度巡检与定向清理（Hook Health Diagnostics & Safe Cleanup）
//
// 职责边界：
// - `inspectThirdPartyHooksSync`：严格只读巡检（never writes / never modifies third-party configs），
//   扫描宿主 Hook 配置文件并附带精确的 JSON 路径、1-based 行号与最小 JSON 片段元数据；
// - `removeThirdPartyHookFromConfig`：仅在用户显式触发时执行最小粒度手术式清理，
//   清理前强制备份原配置至 `.bak` 文件、保留 JSONC 注释与未触碰配置，且永不移除 Vigil 自身 Hook。
// - 识别两类风险：
//   1. `broken_binary`：第三方 Hook 指向的本地可执行文件/脚本已不存在（如残留的 codeisland-bridge）；
//   2. `coexisting_hook`：宿主同时挂载了正常存在的第三方交互/阻塞式 Hook（PreToolUse 等）。
// ============================================================================

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type {
  ManagedAgentSourceId,
  ThirdPartyHookIssue,
  ThirdPartyHookIssueKind,
  ThirdPartyHookMatchEntry,
} from '../../ports/index.js';
import {
  parseJsoncObject,
  readOptionalTextFile,
  updateTopLevelJsoncProperty,
  writeTextFilePreservingSymlink,
} from '../config-file-editor.js';

export interface InspectThirdPartyHooksInput {
  readonly sourceId: ManagedAgentSourceId;
  readonly configPath: string;
  readonly displayConfigPath?: string;
  readonly homeDir?: string;
  readonly existsFn?: (path: string) => boolean;
}

export interface RemoveThirdPartyHookInput {
  readonly sourceId: ManagedAgentSourceId;
  readonly configPath: string;
  readonly displayPath?: string;
  readonly hookName: string;
  readonly hookCommands?: readonly string[];
  readonly backupDir: string;
  readonly homeDir?: string;
}

export interface RemoveThirdPartyHookResult {
  readonly ok: boolean;
  readonly removedCount: number;
  readonly backupPath?: string;
  readonly message: string;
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

interface ExtractedHookCommand {
  readonly command: string;
  readonly entryIndex: number;
  readonly nestedIndex?: number;
  readonly siblingHookCount?: number;
  readonly useNestedSpan: boolean;
  readonly matcher?: string;
  readonly snippet: string;
  readonly jsonPath: string;
}

function extractHookCommandEntry(
  obj: Record<string, unknown>,
): { readonly field: 'command' | 'bash'; readonly command: string } | undefined {
  const entryType = obj.type;
  if (entryType !== undefined && entryType !== 'command') {
    return undefined;
  }
  if (typeof obj.command === 'string') {
    const trimmed = obj.command.trim();
    if (trimmed.length > 0) {
      return { field: 'command', command: trimmed };
    }
  }
  if (typeof obj.bash === 'string') {
    const trimmed = obj.bash.trim();
    if (trimmed.length > 0) {
      return { field: 'bash', command: trimmed };
    }
  }
  return undefined;
}

function extractCommandsFromEventEntries(
  entries: unknown,
  eventName: string,
  jsonPathPrefix: string,
): ExtractedHookCommand[] {
  if (!Array.isArray(entries)) return [];
  const extracted: ExtractedHookCommand[] = [];

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    const entryJsonPath = `${jsonPathPrefix}${eventName}[${entryIndex}]`;

    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        extracted.push({
          command: trimmed,
          entryIndex,
          useNestedSpan: false,
          snippet: JSON.stringify(entry, null, 2),
          jsonPath: entryJsonPath,
        });
      }
      continue;
    }

    const entryObj = asPlainObject(entry);
    if (entryObj === undefined) continue;

    const matcher =
      typeof entryObj.matcher === 'string' && entryObj.matcher.trim().length > 0
        ? entryObj.matcher.trim()
        : undefined;

    const directCmd = extractHookCommandEntry(entryObj);
    if (directCmd !== undefined) {
      extracted.push({
        command: directCmd.command,
        entryIndex,
        useNestedSpan: false,
        ...(matcher === undefined ? {} : { matcher }),
        snippet: JSON.stringify(entry, null, 2),
        jsonPath: entryJsonPath,
      });
    }

    if (Array.isArray(entryObj.hooks)) {
      const nestedEntries = entryObj.hooks;
      const isMultiHookBlock = nestedEntries.length > 1;
      let siblingHookCount = 0;
      for (const nested of nestedEntries) {
        if (typeof nested === 'string' && nested.trim().length > 0) {
          siblingHookCount += 1;
          continue;
        }
        const nestedObj = asPlainObject(nested);
        if (nestedObj !== undefined && extractHookCommandEntry(nestedObj) !== undefined) {
          siblingHookCount += 1;
        }
      }

      for (let nestedIndex = 0; nestedIndex < nestedEntries.length; nestedIndex += 1) {
        const nested = nestedEntries[nestedIndex];
        let trimmed: string | undefined;
        if (typeof nested === 'string') {
          const t = nested.trim();
          if (t.length > 0) trimmed = t;
        } else {
          const nestedObj = asPlainObject(nested);
          if (nestedObj !== undefined) {
            trimmed = extractHookCommandEntry(nestedObj)?.command;
          }
        }
        if (trimmed === undefined) continue;

        extracted.push({
          command: trimmed,
          entryIndex,
          nestedIndex,
          siblingHookCount,
          useNestedSpan: isMultiHookBlock,
          ...(matcher === undefined ? {} : { matcher }),
          snippet: JSON.stringify(isMultiHookBlock ? nested : entry, null, 2),
          jsonPath: isMultiHookBlock
            ? `${entryJsonPath}.hooks[${nestedIndex}]`
            : entryJsonPath,
        });
      }
    }
  }

  return extracted;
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

interface JsoncSpan {
  readonly start: number;
  readonly end: number;
}

function skipJsoncWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function scanJsoncString(
  text: string,
  start: number,
): { readonly end: number; readonly value: string } | undefined {
  if (text[start] !== '"') return undefined;
  let i = start + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '"') {
      try {
        const value = JSON.parse(text.slice(start, i + 1)) as string;
        return { end: i + 1, value };
      } catch {
        return undefined;
      }
    }
    i += 1;
  }
  return undefined;
}

function scanJsoncValueSpan(text: string, start: number): JsoncSpan | undefined {
  const i = skipJsoncWsAndComments(text, start);
  if (i >= text.length) return undefined;
  const ch = text[i]!;

  if (ch === '"') {
    const str = scanJsoncString(text, i);
    return str ? { start: i, end: str.end } : undefined;
  }

  if (ch === '{' || ch === '[') {
    let depth = 0;
    let cursor = i;
    while (cursor < text.length) {
      const cur = text[cursor]!;
      if (cur === '"') {
        const str = scanJsoncString(text, cursor);
        if (!str) return undefined;
        cursor = str.end;
        continue;
      }
      if (cur === '/' && text[cursor + 1] === '/') {
        cursor += 2;
        while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1;
        continue;
      }
      if (cur === '/' && text[cursor + 1] === '*') {
        cursor += 2;
        while (cursor < text.length) {
          if (text[cursor] === '*' && text[cursor + 1] === '/') {
            cursor += 2;
            break;
          }
          cursor += 1;
        }
        continue;
      }
      if (cur === '{' || cur === '[') {
        depth += 1;
      } else if (cur === '}' || cur === ']') {
        depth -= 1;
        if (depth === 0) return { start: i, end: cursor + 1 };
      }
      cursor += 1;
    }
    return undefined;
  }

  let cursor = i;
  while (cursor < text.length) {
    const cur = text[cursor]!;
    if (
      cur === ',' ||
      cur === '}' ||
      cur === ']' ||
      cur === ' ' ||
      cur === '\t' ||
      cur === '\n' ||
      cur === '\r' ||
      cur === '/'
    ) {
      break;
    }
    cursor += 1;
  }
  return cursor > i ? { start: i, end: cursor } : undefined;
}

function findJsoncObjectPropertySpan(
  text: string,
  objSpan: JsoncSpan,
  targetKey: string,
): JsoncSpan | undefined {
  if (text[objSpan.start] !== '{') return undefined;
  let cursor = skipJsoncWsAndComments(text, objSpan.start + 1);
  let matched: JsoncSpan | undefined;

  while (cursor < objSpan.end) {
    if (text[cursor] === '}') break;
    const keyToken = scanJsoncString(text, cursor);
    if (!keyToken) return undefined;

    const colonPos = skipJsoncWsAndComments(text, keyToken.end);
    if (colonPos >= objSpan.end || text[colonPos] !== ':') return undefined;

    const valSpan = scanJsoncValueSpan(text, colonPos + 1);
    if (!valSpan) return undefined;

    if (keyToken.value === targetKey) {
      matched = valSpan;
    }

    const afterVal = skipJsoncWsAndComments(text, valSpan.end);
    if (afterVal < objSpan.end && text[afterVal] === ',') {
      cursor = skipJsoncWsAndComments(text, afterVal + 1);
    } else {
      cursor = afterVal;
    }
  }

  return matched;
}

function findJsoncArrayElementSpan(
  text: string,
  arrSpan: JsoncSpan,
  targetIndex: number,
): JsoncSpan | undefined {
  if (text[arrSpan.start] !== '[') return undefined;
  let cursor = skipJsoncWsAndComments(text, arrSpan.start + 1);
  let idx = 0;

  while (cursor < arrSpan.end) {
    if (text[cursor] === ']') break;
    const elemSpan = scanJsoncValueSpan(text, cursor);
    if (!elemSpan) return undefined;

    if (idx === targetIndex) {
      return elemSpan;
    }
    idx += 1;

    const afterElem = skipJsoncWsAndComments(text, elemSpan.end);
    if (afterElem < arrSpan.end && text[afterElem] === ',') {
      cursor = skipJsoncWsAndComments(text, afterElem + 1);
    } else {
      cursor = afterElem;
    }
  }

  return undefined;
}

function offsetToLineNumber(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function locateHookEntryLineRange(
  rawText: string,
  location: {
    readonly providerKey?: string;
    readonly wrappedInHooks: boolean;
    readonly eventName: string;
    readonly entryIndex: number;
    readonly nestedIndex?: number;
    readonly useNestedSpan: boolean;
  },
): { readonly line: number; readonly endLine: number } | undefined {
  try {
    const rootSpan = scanJsoncValueSpan(rawText, 0);
    if (rootSpan === undefined || rawText[rootSpan.start] !== '{') return undefined;

    let eventMapSpan: JsoncSpan | undefined = rootSpan;
    if (location.providerKey !== undefined) {
      eventMapSpan = findJsoncObjectPropertySpan(rawText, rootSpan, location.providerKey);
    } else if (location.wrappedInHooks) {
      eventMapSpan = findJsoncObjectPropertySpan(rawText, rootSpan, 'hooks');
    }
    if (eventMapSpan === undefined) return undefined;

    const eventArraySpan = findJsoncObjectPropertySpan(rawText, eventMapSpan, location.eventName);
    if (eventArraySpan === undefined) return undefined;

    const entrySpan = findJsoncArrayElementSpan(rawText, eventArraySpan, location.entryIndex);
    if (entrySpan === undefined) return undefined;

    let targetSpan = entrySpan;
    if (location.useNestedSpan && location.nestedIndex !== undefined) {
      const hooksArraySpan = findJsoncObjectPropertySpan(rawText, entrySpan, 'hooks');
      if (hooksArraySpan !== undefined) {
        const nestedSpan = findJsoncArrayElementSpan(rawText, hooksArraySpan, location.nestedIndex);
        if (nestedSpan !== undefined) {
          targetSpan = nestedSpan;
        }
      }
    }

    const line = offsetToLineNumber(rawText, targetSpan.start);
    const endLine = offsetToLineNumber(rawText, Math.max(targetSpan.start, targetSpan.end - 1));
    return { line, endLine };
  } catch {
    return undefined;
  }
}

interface RawFinding {
  readonly kind: ThirdPartyHookIssueKind;
  readonly name: string;
  readonly eventName: string;
  readonly providerKey?: string;
  readonly jsonPath: string;
  readonly matcher?: string;
  readonly command: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly snippet: string;
  readonly missingPath?: string;
}

function collectHookFindingsFromEventMap(
  eventMap: Record<string, unknown>,
  options: {
    readonly homeDir: string;
    readonly existsFn: (path: string) => boolean;
    readonly rawText: string;
    readonly wrappedInHooks: boolean;
    readonly providerName?: string;
    readonly requireKnownEventKey?: boolean;
  },
): RawFinding[] {
  const findings: RawFinding[] = [];
  const jsonPathPrefix =
    options.providerName !== undefined
      ? `${options.providerName}.`
      : options.wrappedInHooks
        ? 'hooks.'
        : '';

  for (const [eventName, rawEntries] of Object.entries(eventMap)) {
    if (!Array.isArray(rawEntries)) continue;
    const eventLower = eventName.trim().toLowerCase();
    if (options.requireKnownEventKey === true && !KNOWN_HOOK_EVENT_NAMES_LOWER.has(eventLower)) {
      continue;
    }

    const extracted = extractCommandsFromEventEntries(rawEntries, eventName, jsonPathPrefix);
    for (const item of extracted) {
      if (isVigilCommand(item.command)) continue;

      const candidatePaths = extractExplicitCandidatePaths(item.command, options.homeDir);
      const missingPath = candidatePaths.find((candidate) => !options.existsFn(candidate));
      const name = deriveHookDisplayName(
        item.command,
        candidatePaths,
        options.homeDir,
        options.providerName,
      );

      let kind: ThirdPartyHookIssueKind | undefined;
      if (missingPath !== undefined) {
        kind = 'broken_binary';
      } else if (INTERACTIVE_EVENT_NAMES_LOWER.has(eventLower)) {
        kind = 'coexisting_hook';
      }
      if (kind === undefined) continue;

      const lineRange = locateHookEntryLineRange(options.rawText, {
        ...(options.providerName === undefined ? {} : { providerKey: options.providerName }),
        wrappedInHooks: options.wrappedInHooks,
        eventName,
        entryIndex: item.entryIndex,
        ...(item.nestedIndex === undefined ? {} : { nestedIndex: item.nestedIndex }),
        useNestedSpan: item.useNestedSpan,
      });

      findings.push({
        kind,
        name,
        eventName,
        ...(options.providerName === undefined ? {} : { providerKey: options.providerName }),
        jsonPath: item.jsonPath,
        ...(item.matcher === undefined ? {} : { matcher: item.matcher }),
        command: item.command,
        ...(lineRange === undefined ? {} : { line: lineRange.line, endLine: lineRange.endLine }),
        snippet: item.snippet,
        ...(kind === 'broken_binary' && missingPath !== undefined ? { missingPath } : {}),
      });
    }
  }

  return findings;
}

function toMatchEntry(item: RawFinding): ThirdPartyHookMatchEntry {
  return {
    eventName: item.eventName,
    ...(item.providerKey === undefined ? {} : { providerKey: item.providerKey }),
    jsonPath: item.jsonPath,
    ...(item.matcher === undefined ? {} : { matcher: item.matcher }),
    command: item.command,
    ...(item.line === undefined ? {} : { line: item.line }),
    ...(item.endLine === undefined ? {} : { endLine: item.endLine }),
    snippet: item.snippet,
    ...(item.missingPath === undefined ? {} : { missingPath: item.missingPath }),
  };
}

function mergeAndPrioritizeFindings(
  findings: readonly RawFinding[],
  displayConfigPath?: string,
): ThirdPartyHookIssue[] {
  const brokenByName = new Map<
    string,
    {
      missingPath: string;
      events: string[];
      entries: ThirdPartyHookMatchEntry[];
      seenKeys: Set<string>;
    }
  >();
  const coexistingByName = new Map<
    string,
    {
      events: string[];
      entries: ThirdPartyHookMatchEntry[];
      seenKeys: Set<string>;
    }
  >();

  for (const item of findings) {
    const entryKey = `${item.jsonPath}\0${item.command}`;
    if (item.kind === 'broken_binary' && item.missingPath !== undefined) {
      let existing = brokenByName.get(item.name);
      if (existing === undefined) {
        existing = {
          missingPath: item.missingPath,
          events: [],
          entries: [],
          seenKeys: new Set<string>(),
        };
        brokenByName.set(item.name, existing);
      }
      if (!existing.events.includes(item.eventName)) {
        existing.events.push(item.eventName);
      }
      if (!existing.seenKeys.has(entryKey)) {
        existing.seenKeys.add(entryKey);
        existing.entries.push(toMatchEntry(item));
      }
    } else if (item.kind === 'coexisting_hook') {
      let existing = coexistingByName.get(item.name);
      if (existing === undefined) {
        existing = {
          events: [],
          entries: [],
          seenKeys: new Set<string>(),
        };
        coexistingByName.set(item.name, existing);
      }
      if (!existing.events.includes(item.eventName)) {
        existing.events.push(item.eventName);
      }
      if (!existing.seenKeys.has(entryKey)) {
        existing.seenKeys.add(entryKey);
        existing.entries.push(toMatchEntry(item));
      }
    }
  }

  const normalizedDisplayPath =
    displayConfigPath !== undefined && displayConfigPath.length > 0 ? displayConfigPath : undefined;
  const issues: ThirdPartyHookIssue[] = [];

  for (const [name, entry] of brokenByName.entries()) {
    issues.push({
      kind: 'broken_binary',
      name,
      missingPath: entry.missingPath,
      events: entry.events,
      ...(normalizedDisplayPath === undefined ? {} : { configPath: normalizedDisplayPath }),
      ...(entry.entries.length > 0 ? { entries: entry.entries } : {}),
      message: `第三方 Hook（${name}）目标程序已不存在，会阻断 Agent 工具调用`,
    });
  }

  for (const [name, entry] of coexistingByName.entries()) {
    if (brokenByName.has(name)) continue;
    issues.push({
      kind: 'coexisting_hook',
      name,
      events: entry.events,
      ...(normalizedDisplayPath === undefined ? {} : { configPath: normalizedDisplayPath }),
      ...(entry.entries.length > 0 ? { entries: entry.entries } : {}),
      message: `同宿主还挂载了第三方 Hook（${name}），可能出现重复弹窗或串行拦截`,
    });
  }

  return issues;
}

function inspectStandardHookFileSync(options: {
  readonly filePath: string;
  readonly displayConfigPath?: string;
  readonly homeDir: string;
  readonly existsFn: (path: string) => boolean;
}): ThirdPartyHookIssue[] {
  const raw = readFileSync(options.filePath, 'utf8');
  if (raw.trim().length === 0) {
    return [];
  }

  const parsed = parseJsoncObject(raw, options.filePath);
  const findings: RawFinding[] = [];

  if (parsed.hooks !== undefined) {
    const hooksMap = asPlainObject(parsed.hooks);
    if (hooksMap === undefined) return [];
    findings.push(
      ...collectHookFindingsFromEventMap(hooksMap, {
        homeDir: options.homeDir,
        existsFn: options.existsFn,
        rawText: raw,
        wrappedInHooks: true,
      }),
    );
    return mergeAndPrioritizeFindings(findings, options.displayConfigPath);
  }

  findings.push(
    ...collectHookFindingsFromEventMap(parsed, {
      homeDir: options.homeDir,
      existsFn: options.existsFn,
      rawText: raw,
      wrappedInHooks: false,
      requireKnownEventKey: true,
    }),
  );
  return mergeAndPrioritizeFindings(findings, options.displayConfigPath);
}

function listCopilotHookFilesSync(configPath: string): string[] {
  const hooksDir = dirname(configPath);
  const files: string[] = [];
  const seen = new Set<string>();

  try {
    const entries = readdirSync(hooksDir, { withFileTypes: true });
    const jsonNames = entries
      .filter((entry) => !entry.isDirectory() && entry.name.toLowerCase().endsWith('.json'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const name of jsonNames) {
      const fullPath = join(hooksDir, name);
      if (!seen.has(fullPath)) {
        seen.add(fullPath);
        files.push(fullPath);
      }
    }
  } catch {
    /* hooksDir 不存在时退回仅检查 configPath */
  }

  if (!seen.has(configPath) && existsSync(configPath)) {
    files.push(configPath);
  }

  return files;
}

function resolveSiblingDisplayPath(
  filePath: string,
  baseConfigPath: string,
  baseDisplayConfigPath: string | undefined,
  homeDir: string,
): string {
  if (baseDisplayConfigPath !== undefined && baseDisplayConfigPath.trim().length > 0) {
    if (filePath === baseConfigPath) {
      return baseDisplayConfigPath;
    }
    const displayDir = dirname(baseDisplayConfigPath.replace(/\\/gu, '/'));
    return displayDir === '.' ? basename(filePath) : `${displayDir}/${basename(filePath)}`;
  }
  return formatDisplayPath(filePath, homeDir);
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

    if (input.sourceId === 'copilot') {
      const files = listCopilotHookFilesSync(input.configPath);
      const issues: ThirdPartyHookIssue[] = [];
      for (const filePath of files) {
        try {
          const displayPath = resolveSiblingDisplayPath(
            filePath,
            input.configPath,
            input.displayConfigPath,
            homeDir,
          );
          issues.push(
            ...inspectStandardHookFileSync({
              filePath,
              displayConfigPath: displayPath,
              homeDir,
              existsFn,
            }),
          );
        } catch {
          /* 单个损坏的兄弟文件不影响其余文件巡检 */
        }
      }
      return issues;
    }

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
            rawText: raw,
            wrappedInHooks: false,
            providerName: providerKey,
          }),
        );
      }
      return mergeAndPrioritizeFindings(findings, input.displayConfigPath);
    }

    if (parsed.hooks !== undefined) {
      const hooksMap = asPlainObject(parsed.hooks);
      if (hooksMap === undefined) return [];
      findings.push(
        ...collectHookFindingsFromEventMap(hooksMap, {
          homeDir,
          existsFn,
          rawText: raw,
          wrappedInHooks: true,
        }),
      );
      return mergeAndPrioritizeFindings(findings, input.displayConfigPath);
    }

    findings.push(
      ...collectHookFindingsFromEventMap(parsed, {
        homeDir,
        existsFn,
        rawText: raw,
        wrappedInHooks: false,
        requireKnownEventKey: true,
      }),
    );
    return mergeAndPrioritizeFindings(findings, input.displayConfigPath);
  } catch {
    return [];
  }
}

function formatDisplayPath(targetPath: string, homeDir: string): string {
  const normalizedHome = homeDir.endsWith('/') ? homeDir.slice(0, -1) : homeDir;
  if (normalizedHome.length === 0) return targetPath;
  if (targetPath === normalizedHome) return '~';
  if (targetPath.startsWith(`${normalizedHome}/`)) {
    return `~${targetPath.slice(normalizedHome.length)}`;
  }
  return targetPath;
}

const configMutationQueueByPath = new Map<string, Promise<unknown>>();

function runSerializedByConfigPath<T>(configPath: string, task: () => Promise<T>): Promise<T> {
  const previous = configMutationQueueByPath.get(configPath) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (configMutationQueueByPath.get(configPath) === tracked) {
      configMutationQueueByPath.delete(configPath);
    }
  });
  configMutationQueueByPath.set(configPath, tracked);
  return next;
}

function hasAnyHookEntries(parsed: Record<string, unknown>): boolean {
  const hooksMap = asPlainObject(parsed.hooks);
  if (hooksMap !== undefined) {
    for (const entries of Object.values(hooksMap)) {
      if (Array.isArray(entries) && entries.length > 0) {
        return true;
      }
    }
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!KNOWN_HOOK_EVENT_NAMES_LOWER.has(key.trim().toLowerCase())) {
      continue;
    }
    if (Array.isArray(value) && value.length > 0) {
      return true;
    }
  }
  return false;
}

interface RemoveSingleFileOutcome {
  readonly ok: boolean;
  readonly removedCount: number;
  readonly backupPath?: string;
  readonly deletedEmptyFile?: boolean;
  readonly displayPath: string;
  readonly notFound?: boolean;
  readonly message: string;
}

/**
 * 仅在用户显式触发时，从宿主 Hook 配置文件中定向清理指定的第三方 Hook 条目：
 * - 永不删除 Vigil 自身注册的 Hook；
 * - 尽量保留原文件的 JSONC 注释、键序与未触碰顶层配置；
 * - 写入前强制校验目标内容可解析，并备份原始文件至 `backupDir`。
 */
export async function removeThirdPartyHookFromConfig(
  input: RemoveThirdPartyHookInput,
): Promise<RemoveThirdPartyHookResult> {
  if (input.sourceId === 'pi') {
    return {
      ok: false,
      removedCount: 0,
      message: 'Pi 扩展不支持通过 Hook 配置清理工具操作',
    };
  }

  const hookName = input.hookName.trim();
  if (hookName.length === 0) {
    return {
      ok: false,
      removedCount: 0,
      message: '未指定待清理的第三方 Hook 名称',
    };
  }

  const homeDir = input.homeDir ?? homedir();

  if (input.sourceId === 'copilot') {
    const files = listCopilotHookFilesSync(input.configPath);
    if (files.length === 0) {
      return {
        ok: false,
        removedCount: 0,
        message: '配置文件不存在或为空，无需清理',
      };
    }

    const primaryBaseLower = basename(input.configPath).toLowerCase();
    const outcomes: RemoveSingleFileOutcome[] = [];
    for (const filePath of files) {
      const siblingDisplayPath = resolveSiblingDisplayPath(
        filePath,
        input.configPath,
        input.displayPath,
        homeDir,
      );
      const isNonPrimarySibling = basename(filePath).toLowerCase() !== primaryBaseLower;
      const outcome = await runSerializedByConfigPath(filePath, () =>
        removeThirdPartyHookFromSingleFileUnlocked(
          {
            ...input,
            configPath: filePath,
            displayPath: siblingDisplayPath,
            hookName,
            homeDir,
          },
          { deleteIfEmptySibling: isNonPrimarySibling },
        ),
      );
      outcomes.push(outcome);
    }

    const affected = outcomes.filter((item) => item.ok && item.removedCount > 0);
    if (affected.length === 0) {
      if (outcomes.length === 1 && outcomes[0] !== undefined) {
        return {
          ok: false,
          removedCount: 0,
          message: outcomes[0].message,
        };
      }
      const firstHardError = outcomes.find((item) => item.notFound !== true);
      if (firstHardError !== undefined && outcomes.every((item) => item.notFound !== true)) {
        return {
          ok: false,
          removedCount: 0,
          message: firstHardError.message,
        };
      }
      return {
        ok: false,
        removedCount: 0,
        message: `未在配置文件中找到「${hookName}」的匹配条目（可能已被手动清理）`,
      };
    }

    const totalRemoved = affected.reduce((sum, item) => sum + item.removedCount, 0);
    const primaryBackupPath = affected[0]?.backupPath;
    const displayBackupPath =
      primaryBackupPath !== undefined ? formatDisplayPath(primaryBackupPath, homeDir) : undefined;
    const deletedCount = affected.filter((item) => item.deletedEmptyFile === true).length;

    let message: string;
    if (affected.length === 1) {
      const single = affected[0]!;
      const backupSuffix =
        displayBackupPath !== undefined ? `（原配置已备份至 ${displayBackupPath}）` : '（原配置已备份）';
      if (single.deletedEmptyFile === true) {
        message = `已从 ${single.displayPath} 清理「${hookName}」的 ${single.removedCount} 处配置并移除空配置文件${backupSuffix}`;
      } else {
        message = `已从 ${single.displayPath} 清理 ${single.removedCount} 处「${hookName}」Hook${backupSuffix}`;
      }
    } else {
      const pathsLabel = affected.map((item) => item.displayPath).join('、');
      const deletedClause = deletedCount > 0 ? `并移除 ${deletedCount} 个空配置文件` : '';
      const backupSuffix =
        displayBackupPath !== undefined ? `（原配置已备份至 ${displayBackupPath}）` : '（原配置已备份）';
      message = `已从 ${pathsLabel} 清理 ${totalRemoved} 处「${hookName}」Hook${deletedClause}${backupSuffix}`;
    }

    return {
      ok: true,
      removedCount: totalRemoved,
      ...(primaryBackupPath === undefined ? {} : { backupPath: primaryBackupPath }),
      message,
    };
  }

  const singleOutcome = await runSerializedByConfigPath(input.configPath, () =>
    removeThirdPartyHookFromSingleFileUnlocked({ ...input, hookName, homeDir }),
  );
  return {
    ok: singleOutcome.ok,
    removedCount: singleOutcome.removedCount,
    ...(singleOutcome.backupPath === undefined ? {} : { backupPath: singleOutcome.backupPath }),
    message: singleOutcome.message,
  };
}

async function removeThirdPartyHookFromSingleFileUnlocked(
  input: RemoveThirdPartyHookInput,
  options?: { readonly deleteIfEmptySibling?: boolean },
): Promise<RemoveSingleFileOutcome> {
  const homeDir = input.homeDir ?? homedir();
  const displayPath =
    input.displayPath !== undefined && input.displayPath.trim().length > 0
      ? input.displayPath
      : formatDisplayPath(input.configPath, homeDir);

  if (input.sourceId === 'pi') {
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      message: 'Pi 扩展不支持通过 Hook 配置清理工具操作',
    };
  }

  const hookName = input.hookName.trim();
  if (hookName.length === 0) {
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      message: '未指定待清理的第三方 Hook 名称',
    };
  }

  let raw: string | undefined;
  try {
    raw = await readOptionalTextFile(input.configPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      message: `读取配置文件失败：${detail}`,
    };
  }

  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      notFound: true,
      message: '配置文件不存在或为空，无需清理',
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsoncObject(raw, input.configPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      message: `配置文件语法无效，已中止清理以保护原配置：${detail}`,
    };
  }

  const normalizedTargets = (input.hookCommands ?? [])
    .map((cmd) => cmd.trim())
    .filter((cmd) => cmd.length > 0);
  const targetCommands = normalizedTargets.length > 0 ? new Set(normalizedTargets) : undefined;

  const shouldRemoveCommand = (command: string, providerName?: string): boolean => {
    const trimmed = command.trim();
    if (trimmed.length === 0) return false;
    if (isVigilCommand(trimmed)) return false;

    const candidatePaths = extractExplicitCandidatePaths(trimmed, homeDir);
    const derivedName = deriveHookDisplayName(trimmed, candidatePaths, homeDir, providerName);
    const matchesName =
      providerName !== undefined
        ? derivedName === hookName || providerName === hookName
        : derivedName === hookName;
    if (!matchesName) return false;

    if (targetCommands !== undefined && targetCommands.size > 0) {
      return targetCommands.has(trimmed);
    }
    return true;
  };

  const filterEventEntries = (
    rawEntries: unknown,
    providerName?: string,
  ): { readonly nextEntries: unknown[]; readonly removedInEvent: number; readonly changed: boolean } => {
    if (!Array.isArray(rawEntries)) {
      return { nextEntries: [], removedInEvent: 0, changed: false };
    }

    const nextEntries: unknown[] = [];
    let removedInEvent = 0;
    let changed = false;

    for (const entry of rawEntries) {
      if (typeof entry === 'string') {
        if (shouldRemoveCommand(entry, providerName)) {
          removedInEvent += 1;
          changed = true;
          continue;
        }
        nextEntries.push(entry);
        continue;
      }

      const entryObj = asPlainObject(entry);
      if (entryObj === undefined) {
        nextEntries.push(entry);
        continue;
      }

      const directCmd = extractHookCommandEntry(entryObj);
      const directMatches =
        directCmd !== undefined && shouldRemoveCommand(directCmd.command, providerName);

      let nextHooks: unknown[] | undefined;
      let nestedRemoved = 0;
      if (Array.isArray(entryObj.hooks)) {
        nextHooks = [];
        for (const nested of entryObj.hooks) {
          if (typeof nested === 'string') {
            if (shouldRemoveCommand(nested, providerName)) {
              nestedRemoved += 1;
              continue;
            }
            nextHooks.push(nested);
            continue;
          }
          const nestedObj = asPlainObject(nested);
          const nestedCmd = nestedObj !== undefined ? extractHookCommandEntry(nestedObj) : undefined;
          if (nestedCmd !== undefined && shouldRemoveCommand(nestedCmd.command, providerName)) {
            nestedRemoved += 1;
            continue;
          }
          nextHooks.push(nested);
        }
      }

      const removedInEntry = (directMatches ? 1 : 0) + nestedRemoved;
      if (removedInEntry === 0) {
        nextEntries.push(entry);
        continue;
      }

      removedInEvent += removedInEntry;
      changed = true;

      const directRemains = directCmd !== undefined && !directMatches;
      const hooksRemain = nextHooks !== undefined && nextHooks.length > 0;
      if (!directRemains && !hooksRemain) {
        continue;
      }

      const copy: Record<string, unknown> = { ...entryObj };
      if (directMatches && directCmd !== undefined) {
        delete copy[directCmd.field];
      }
      if (nextHooks !== undefined) {
        if (nextHooks.length > 0) {
          copy.hooks = nextHooks;
        } else {
          delete copy.hooks;
        }
      }
      nextEntries.push(copy);
    }

    return { nextEntries, removedInEvent, changed };
  };

  let nextRaw = raw;
  let totalRemoved = 0;

  if (input.sourceId === 'antigravity') {
    for (const [providerKey, providerVal] of Object.entries(parsed)) {
      if (providerKey === 'agent-pulse') continue;
      const eventMap = asPlainObject(providerVal);
      if (eventMap === undefined) continue;

      let providerChanged = false;
      const nextEventMap: Record<string, unknown> = { ...eventMap };
      for (const [eventName, rawEntries] of Object.entries(eventMap)) {
        const filtered = filterEventEntries(rawEntries, providerKey);
        if (filtered.changed) {
          providerChanged = true;
          totalRemoved += filtered.removedInEvent;
          if (filtered.nextEntries.length > 0) {
            nextEventMap[eventName] = filtered.nextEntries;
          } else {
            delete nextEventMap[eventName];
          }
        }
      }

      if (providerChanged) {
        const replacement = Object.keys(nextEventMap).length > 0 ? nextEventMap : undefined;
        nextRaw = updateTopLevelJsoncProperty(nextRaw, providerKey, replacement);
      }
    }
  } else if (parsed.hooks !== undefined) {
    const hooksMap = asPlainObject(parsed.hooks);
    if (hooksMap !== undefined) {
      let hooksChanged = false;
      const nextHooksMap: Record<string, unknown> = { ...hooksMap };
      for (const [eventName, rawEntries] of Object.entries(hooksMap)) {
        const filtered = filterEventEntries(rawEntries);
        if (filtered.changed) {
          hooksChanged = true;
          totalRemoved += filtered.removedInEvent;
          if (filtered.nextEntries.length > 0) {
            nextHooksMap[eventName] = filtered.nextEntries;
          } else {
            delete nextHooksMap[eventName];
          }
        }
      }

      if (hooksChanged) {
        const replacement = Object.keys(nextHooksMap).length > 0 ? nextHooksMap : undefined;
        nextRaw = updateTopLevelJsoncProperty(nextRaw, 'hooks', replacement);
      }
    }
  } else {
    for (const [eventName, rawEntries] of Object.entries(parsed)) {
      if (!KNOWN_HOOK_EVENT_NAMES_LOWER.has(eventName.trim().toLowerCase())) continue;
      const filtered = filterEventEntries(rawEntries);
      if (filtered.changed) {
        totalRemoved += filtered.removedInEvent;
        const replacement = filtered.nextEntries.length > 0 ? filtered.nextEntries : undefined;
        nextRaw = updateTopLevelJsoncProperty(nextRaw, eventName, replacement);
      }
    }
  }

  if (totalRemoved === 0) {
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      notFound: true,
      message: `未在配置文件中找到「${hookName}」的匹配条目（可能已被手动清理）`,
    };
  }

  let nextParsed: Record<string, unknown>;
  try {
    nextParsed = parseJsoncObject(nextRaw, input.configPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      message: `生成清理后配置校验失败，已保留原文件：${detail}`,
    };
  }

  const shouldDeleteEmptySibling =
    options?.deleteIfEmptySibling === true && !hasAnyHookEntries(nextParsed);

  const uniqueSuffix = Math.random().toString(16).slice(2, 8);
  const backupPath = join(
    input.backupDir,
    `${input.sourceId}-${basename(input.configPath)}-${Date.now()}-${uniqueSuffix}.bak`,
  );
  try {
    await mkdir(input.backupDir, { recursive: true });
    await writeFile(backupPath, raw, 'utf8');
    if (shouldDeleteEmptySibling) {
      await rm(input.configPath, { force: true });
    } else {
      await writeTextFilePreservingSymlink(input.configPath, nextRaw);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      removedCount: 0,
      displayPath,
      message: `备份或写入配置文件失败：${detail}`,
    };
  }

  const displayBackupPath = formatDisplayPath(backupPath, homeDir);
  return {
    ok: true,
    removedCount: totalRemoved,
    backupPath,
    deletedEmptyFile: shouldDeleteEmptySibling,
    displayPath,
    message: shouldDeleteEmptySibling
      ? `已从 ${displayPath} 清理「${hookName}」的 ${totalRemoved} 处配置并移除空配置文件（原配置已备份至 ${displayBackupPath}）`
      : `已清理 ${totalRemoved} 处「${hookName}」Hook（原配置已备份至 ${displayBackupPath}）`,
  };
}
