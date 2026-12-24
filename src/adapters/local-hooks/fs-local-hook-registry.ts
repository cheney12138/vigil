// ============================================================================
// FsLocalHookRegistry — 全本机 Coding Agent Hook 盘点与安全治理适配器
//
// 实现 `LocalHookRegistryPort`：
// 1. 扫描本机 7 类 Agent（Antigravity、Claude Code、Codex、WorkBuddy、DSH、
//    Copilot、Pi）的用户配置 Hook、插件 Hook 与 Pi 扩展；
// 2. 按逻辑来源聚合同一配置跨多个事件的 Hook 条目，降噪并计算稳定 ID；
// 3. 支持无损屏蔽（暂存至 `<vigilDir>/muted-hooks.json`）、一键恢复、
//    以及先备份至 `<vigilDir>/backups/hooks/` 再彻底卸载；
// 4. 严格保护 Vigil 自身 Hook，禁止通过本适配器屏蔽或卸载。
// ============================================================================

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';

import {
  buildLocalHooksSnapshot,
  classifyLocalHookConflicts,
  type LocalHookAgentId,
  type LocalHookItem,
  type LocalHookMutationAction,
  type LocalHookMutationResult,
  type LocalHookOriginKind,
  type LocalHooksSnapshot,
} from '../../domain/local-hooks.js';
import type { LocalHookRegistryPort } from '../../ports/index.js';
import { formatDisplayPath } from '../managed-artifacts/paths.js';
import { parseJsoncObject } from '../shared/surgical-config-editor.js';

export interface FsLocalHookRegistryOptions {
  readonly homeDir?: string;
  readonly vigilDir?: string;
  readonly geminiConfigDir?: string;
  readonly claudeRoot?: string;
  readonly codexRoot?: string;
  readonly workBuddyRoot?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
  readonly piExtensionsDir?: string;
}

type EventMapContainerKind = 'settings_hooks' | 'hooks_json_nested' | 'hooks_json_top_level';

interface StashedEventMapEntry {
  readonly eventName: string;
  readonly matcher?: string;
  readonly entryFormat: 'direct' | 'nested';
  readonly hookEntry: unknown;
}

type MutedStashPayload =
  | {
      readonly kind: 'named_group';
      readonly groupKey: string;
      readonly groupData: Record<string, unknown>;
    }
  | {
      readonly kind: 'event_map';
      readonly containerKind: EventMapContainerKind;
      readonly items: readonly StashedEventMapEntry[];
    }
  | {
      readonly kind: 'copilot_file';
      readonly rawContent: string;
    }
  | {
      readonly kind: 'pi_extension';
      readonly entryName: string;
      readonly isDirectory: boolean;
      readonly stashPath: string;
    };

interface MutedHookStashRecord {
  readonly hookId: string;
  readonly name: string;
  readonly agentType: LocalHookAgentId;
  readonly originKind: LocalHookOriginKind;
  readonly pluginName?: string;
  readonly isVigil: false;
  readonly events: readonly string[];
  readonly matchers: readonly string[];
  readonly commandPreview: string;
  readonly scriptPath?: string;
  readonly configPath: string;
  readonly displayConfigPath: string;
  readonly entryCount: number;
  readonly note?: string;
  readonly mutedAt: number;
  readonly logicalKey: string;
  readonly payload: MutedStashPayload;
}

interface MutedHooksFile {
  readonly version: 1;
  readonly entries: Record<string, MutedHookStashRecord>;
}

interface ExtractedEventCommand {
  readonly eventName: string;
  readonly entryIndex: number;
  readonly nestedIndex?: number;
  readonly matcher?: string;
  readonly command: string;
  readonly entryFormat: 'direct' | 'nested';
  readonly rawEntry: unknown;
}

interface ActiveHookDescriptor {
  readonly item: LocalHookItem;
  readonly logicalKey: string;
  readonly payload: MutedStashPayload;
}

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
  'hook.cjs',
  'hook.py',
  'run.sh',
  'bridge',
  'cli.js',
  'cli.mjs',
  'start.sh',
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

const SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|js|cjs|mjs|ts|py|rb|pl)$/iu;

const PI_EXTENSION_FILE_RE = /\.(?:ts|js|mjs)$/iu;

const VIGIL_MUTE_DENIED_MSG = 'Vigil 自身 Hook 请在上方「已接入工具」开关中管理';

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function deepCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function computeLocalHookId(
  agentType: LocalHookAgentId,
  configPath: string,
  logicalKey: string,
): string {
  const hash = createHash('sha1')
    .update(`${agentType}\0${configPath}\0${logicalKey}`)
    .digest('hex')
    .slice(0, 12);
  return `lh:${hash}`;
}

function atomicWriteTextSync(targetPath: string, content: string, defaultMode = 0o644): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });

  let mode = defaultMode;
  try {
    mode = statSync(targetPath).mode & 0o777;
  } catch {
    // New file uses defaultMode.
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

function atomicWriteJsonSync(targetPath: string, data: unknown, defaultMode = 0o644): void {
  atomicWriteTextSync(targetPath, `${JSON.stringify(data, null, 2)}\n`, defaultMode);
}

function movePathWithCrossDeviceFallback(sourcePath: string, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o755 });
  try {
    rmSync(destPath, { recursive: true, force: true });
  } catch {
    // ignore
  }
  try {
    renameSync(sourcePath, destPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EXDEV') {
      cpSync(sourcePath, destPath, { recursive: true });
      rmSync(sourcePath, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

function readJsoncSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, 'utf8');
    return parseJsoncObject(raw, filePath);
  } catch {
    return undefined;
  }
}

function readTextSafe(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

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

function expandHomeVars(rawPath: string, homeDir: string): string {
  if (rawPath.startsWith('~/')) {
    return join(homeDir, rawPath.slice(2));
  }
  if (rawPath.startsWith('$HOME/')) {
    return join(homeDir, rawPath.slice('$HOME/'.length));
  }
  if (rawPath.startsWith('${HOME}/')) {
    return join(homeDir, rawPath.slice('${HOME}/'.length));
  }
  return rawPath;
}

function isScriptOrPathToken(token: string): boolean {
  if (
    token.startsWith('/') ||
    token.startsWith('~/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('$HOME/') ||
    token.startsWith('${HOME}/')
  ) {
    return true;
  }
  return token.includes('/') || SCRIPT_EXT_RE.test(token);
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

function extractScriptPathFromCommand(
  command: string,
  homeDir: string,
  depth = 0,
): string | undefined {
  if (depth > 3) return undefined;
  const rawTokens = tokenizeShellCommand(command);
  let idx = 0;
  while (idx < rawTokens.length && isEnvAssignmentToken(rawTokens[idx]!)) {
    idx += 1;
  }
  if (idx >= rawTokens.length) return undefined;

  const tokens = rawTokens.slice(idx);
  const head = tokens[0]!;
  const headBase = normalizeRunnerBase(head);

  if (head === '[' || head === '[[' || head === 'test') {
    const opIdx = tokens.findIndex((tok) => tok === '||' || tok === '&&');
    if (opIdx >= 0 && opIdx + 1 < tokens.length) {
      const restCmd = tokens
        .slice(opIdx + 1)
        .map((t) => (/\s/u.test(t) ? `"${t}"` : t))
        .join(' ');
      return extractScriptPathFromCommand(restCmd, homeDir, depth + 1);
    }
    const fallbackPath = tokens.find((tok) => isScriptOrPathToken(tok));
    if (fallbackPath !== undefined) {
      return expandHomeVars(fallbackPath, homeDir).replace(/\\/gu, '/');
    }
    return undefined;
  }

  if (headBase === 'env') {
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (tok === '-S' || tok === '--split-string') {
        if (j + 1 < tokens.length) {
          return extractScriptPathFromCommand(tokens[j + 1]!, homeDir, depth + 1);
        }
        return undefined;
      }
      if (tok.startsWith('-') || isEnvAssignmentToken(tok)) {
        j += tok === '-u' || tok === '--unset' ? 2 : 1;
        continue;
      }
      const innerCmd = tokens
        .slice(j)
        .map((t) => (/\s/u.test(t) ? `"${t}"` : t))
        .join(' ');
      return extractScriptPathFromCommand(innerCmd, homeDir, depth + 1);
    }
    return undefined;
  }

  if (SHELL_RUNNERS.has(headBase)) {
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (isShellInlineCommandFlag(tok)) {
        if (j + 1 < tokens.length) {
          return extractScriptPathFromCommand(tokens[j + 1]!, homeDir, depth + 1);
        }
        return undefined;
      }
      if (tok.startsWith('-')) {
        j += 1;
        continue;
      }
      if (isScriptOrPathToken(tok)) {
        return expandHomeVars(tok, homeDir).replace(/\\/gu, '/');
      }
      break;
    }
    return undefined;
  }

  if (SCRIPT_RUNNERS.has(headBase)) {
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j]!;
      if (tok === '--') {
        if (j + 1 < tokens.length && isScriptOrPathToken(tokens[j + 1]!)) {
          return expandHomeVars(tokens[j + 1]!, homeDir).replace(/\\/gu, '/');
        }
        break;
      }
      if (tok.startsWith('-')) {
        const flagName = tok.split('=')[0]!;
        if (FLAGS_WITH_VALUE.has(flagName) && !tok.includes('=')) {
          if (flagName === '-e' || flagName === '--eval' || flagName === '-c' || flagName === '-m') {
            return undefined;
          }
          j += 2;
          continue;
        }
        j += 1;
        continue;
      }
      if (isScriptOrPathToken(tok)) {
        return expandHomeVars(tok, homeDir).replace(/\\/gu, '/');
      }
      break;
    }
    return undefined;
  }

  if (isScriptOrPathToken(head)) {
    return expandHomeVars(head, homeDir).replace(/\\/gu, '/');
  }

  return undefined;
}

function deriveCommandLogicalIdentity(
  command: string,
  homeDir: string,
  fallbackPluginName?: string,
): {
  readonly isVigil: boolean;
  readonly logicalKey: string;
  readonly name: string;
  readonly scriptPath?: string;
} {
  if (isVigilCommand(command)) {
    return {
      isVigil: true,
      logicalKey: 'vigil',
      name: 'Vigil (agent-pulse)',
    };
  }

  const scriptPath = extractScriptPathFromCommand(command, homeDir);
  if (scriptPath !== undefined) {
    const file = basename(scriptPath);
    let displayName = file;
    if (GENERIC_FILENAMES.has(file.toLowerCase())) {
      const parent = basename(dirname(scriptPath));
      if (parent && parent !== '.' && parent !== '/' && !GENERIC_PARENT_DIRS.has(parent.toLowerCase())) {
        displayName = `${parent}/${file}`;
      }
    }
    return {
      isVigil: false,
      logicalKey: scriptPath,
      name: displayName,
      scriptPath,
    };
  }

  const tokens = tokenizeShellCommand(command);
  let idx = 0;
  while (idx < tokens.length && isEnvAssignmentToken(tokens[idx]!)) {
    idx += 1;
  }
  const head = tokens[idx] ?? command.trim();
  const base = basename(head.replace(/\\/gu, '/')) || command.trim();
  const baseLower = base.toLowerCase();
  if (
    fallbackPluginName !== undefined &&
    fallbackPluginName.length > 0 &&
    (SHELL_RUNNERS.has(baseLower) || SCRIPT_RUNNERS.has(baseLower))
  ) {
    return {
      isVigil: false,
      logicalKey: `plugin:${fallbackPluginName}`,
      name: fallbackPluginName,
    };
  }
  return {
    isVigil: false,
    logicalKey: base,
    name: base,
  };
}

function isVigilCommand(command: string): boolean {
  if (/\bhook\s+(?:agy|pre-tool|claude|codex|dsh|workbuddy|copilot)\b/iu.test(command)) {
    return true;
  }
  if (/\bdist[\\/]app[\\/]cli\.js\s+hook\b/iu.test(command)) {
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

function extractCommandField(obj: Record<string, unknown>): string | undefined {
  const entryType = obj.type;
  if (entryType !== undefined && entryType !== 'command' && entryType !== 'bash') {
    return undefined;
  }
  if (typeof obj.command === 'string' && obj.command.trim().length > 0) {
    return obj.command.trim();
  }
  if (typeof obj.bash === 'string' && obj.bash.trim().length > 0) {
    return obj.bash.trim();
  }
  return undefined;
}

function extractEventCommandsFromMap(eventMap: Record<string, unknown>): ExtractedEventCommand[] {
  const results: ExtractedEventCommand[] = [];
  for (const [eventName, rawEntries] of Object.entries(eventMap)) {
    if (!Array.isArray(rawEntries)) continue;

    for (let entryIndex = 0; entryIndex < rawEntries.length; entryIndex += 1) {
      const entry = rawEntries[entryIndex];
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed.length > 0) {
          results.push({
            eventName,
            entryIndex,
            command: trimmed,
            entryFormat: 'direct',
            rawEntry: entry,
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

      const directCmd = extractCommandField(entryObj);
      if (directCmd !== undefined) {
        results.push({
          eventName,
          entryIndex,
          ...(matcher === undefined ? {} : { matcher }),
          command: directCmd,
          entryFormat: 'direct',
          rawEntry: entry,
        });
      }

      if (Array.isArray(entryObj.hooks)) {
        for (let nestedIndex = 0; nestedIndex < entryObj.hooks.length; nestedIndex += 1) {
          const nested = entryObj.hooks[nestedIndex];
          let cmd: string | undefined;
          if (typeof nested === 'string') {
            const t = nested.trim();
            if (t.length > 0) cmd = t;
          } else {
            const nestedObj = asPlainObject(nested);
            if (nestedObj !== undefined) {
              cmd = extractCommandField(nestedObj);
            }
          }
          if (cmd !== undefined) {
            results.push({
              eventName,
              entryIndex,
              nestedIndex,
              ...(matcher === undefined ? {} : { matcher }),
              command: cmd,
              entryFormat: 'nested',
              rawEntry: nested,
            });
          }
        }
      }
    }
  }
  return results;
}

function deduplicateStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (val.length > 0 && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function formatCommandPreview(commands: readonly string[]): string {
  const unique = deduplicateStrings(commands);
  if (unique.length === 0) return '';
  const first = unique[0]!;
  return first.length > 220 ? `${first.slice(0, 217)}...` : first;
}

function deriveClaudePluginName(pluginsRoot: string, hooksJsonPath: string): string {
  const relDir = relative(pluginsRoot, dirname(hooksJsonPath));
  if (!relDir || relDir === '.') return 'claude-plugin';
  const genericSegments = new Set([
    'hooks',
    'plugin',
    'plugins',
    '.claude-plugin',
    'marketplaces',
    'cache',
  ]);
  const segments = relDir
    .split(sep)
    .filter((seg) => seg.length > 0 && !genericSegments.has(seg.toLowerCase()));
  return segments.at(-1) ?? relDir;
}

function walkPluginHooksJson(dir: string, currentDepth: number, maxDepth: number, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const fullPath = join(dir, entry.name);

    let isFile = entry.isFile();
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(fullPath);
        isFile = st.isFile();
        isDir = st.isDirectory();
      } catch {
        continue;
      }
    }

    if (isFile && entry.name === 'hooks.json') {
      out.push(fullPath);
    } else if (isDir && currentDepth < maxDepth) {
      walkPluginHooksJson(fullPath, currentDepth + 1, maxDepth, out);
    }
  }
}

export class FsLocalHookRegistry implements LocalHookRegistryPort {
  private readonly homeDir: string;
  private readonly vigilDir: string;
  private readonly geminiConfigDir: string;
  private readonly claudeRoot: string;
  private readonly codexRoot: string;
  private readonly workBuddyRoot: string;
  private readonly dshRoot: string;
  private readonly copilotRoot: string;
  private readonly piExtensionsDir: string;

  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(options?: FsLocalHookRegistryOptions) {
    this.homeDir = options?.homeDir ?? homedir();
    this.vigilDir = options?.vigilDir ?? join(this.homeDir, '.vigil');
    this.geminiConfigDir = options?.geminiConfigDir ?? join(this.homeDir, '.gemini', 'config');
    this.claudeRoot = options?.claudeRoot ?? join(this.homeDir, '.claude');
    this.codexRoot = options?.codexRoot ?? join(this.homeDir, '.codex');
    this.workBuddyRoot = options?.workBuddyRoot ?? join(this.homeDir, '.workbuddy');
    this.dshRoot = options?.dshRoot ?? join(this.homeDir, '.dsh');
    this.copilotRoot = options?.copilotRoot ?? join(this.homeDir, '.copilot');
    this.piExtensionsDir = options?.piExtensionsDir ?? join(this.homeDir, '.pi', 'agent', 'extensions');
  }

  private get mutedHooksPath(): string {
    return join(this.vigilDir, 'muted-hooks.json');
  }

  private get mutedPiExtensionsDir(): string {
    return join(this.vigilDir, 'muted-pi-extensions');
  }

  private get backupsHooksDir(): string {
    return join(this.vigilDir, 'backups', 'hooks');
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.catch(() => undefined);
    return next;
  }

  async inspectSnapshot(options?: { readonly nowMs?: number }): Promise<LocalHooksSnapshot> {
    const nowMs = options?.nowMs ?? Date.now();
    const activeDescriptors = this.scanAllActiveHooks();
    const mutedFile = this.readMutedHooksFile();

    const activeIds = new Set<string>();
    const items: LocalHookItem[] = [];

    for (const descriptor of activeDescriptors) {
      activeIds.add(descriptor.item.id);
      items.push(descriptor.item);
    }

    for (const record of Object.values(mutedFile.entries)) {
      if (activeIds.has(record.hookId)) continue;
      const { riskLevel, conflicts } = classifyLocalHookConflicts({
        isVigil: false,
        status: 'muted',
        name: record.name,
        pluginName: record.pluginName,
        commandPreview: record.commandPreview,
        scriptPath: record.scriptPath,
        events: record.events,
      });

      items.push({
        id: record.hookId,
        name: record.name,
        agentType: record.agentType,
        originKind: record.originKind,
        ...(record.pluginName === undefined ? {} : { pluginName: record.pluginName }),
        status: 'muted',
        isVigil: false,
        events: record.events,
        matchers: record.matchers,
        commandPreview: record.commandPreview,
        ...(record.scriptPath === undefined ? {} : { scriptPath: record.scriptPath }),
        configPath: record.configPath,
        displayConfigPath: record.displayConfigPath,
        entryCount: record.entryCount,
        riskLevel,
        conflicts,
        mutedAt: record.mutedAt,
        canMute: true,
        canUninstall: true,
        ...(record.note === undefined ? {} : { note: record.note }),
      });
    }

    return buildLocalHooksSnapshot(items, nowMs);
  }

  async mutateHook(input: {
    readonly hookId: string;
    readonly action: LocalHookMutationAction;
    readonly nowMs?: number;
  }): Promise<LocalHookMutationResult> {
    return this.enqueueMutation(async () => {
      const nowMs = input.nowMs ?? Date.now();
      const activeDescriptors = this.scanAllActiveHooks();
      const activeMatch = activeDescriptors.find((d) => d.item.id === input.hookId);
      const mutedFile = this.readMutedHooksFile();
      const mutedMatch = mutedFile.entries[input.hookId];

      if (input.action === 'mute') {
        if (activeMatch !== undefined) {
          if (activeMatch.item.isVigil) {
            return {
              ok: false,
              action: 'mute',
              hookId: input.hookId,
              message: VIGIL_MUTE_DENIED_MSG,
              snapshot: await this.inspectSnapshot({ nowMs }),
            };
          }
          this.applyMute(activeMatch, mutedFile, nowMs);
          return {
            ok: true,
            action: 'mute',
            hookId: input.hookId,
            message: `已无损屏蔽「${activeMatch.item.name}」，可随时一键恢复`,
            snapshot: await this.inspectSnapshot({ nowMs }),
          };
        }
        if (mutedMatch !== undefined) {
          return {
            ok: true,
            action: 'mute',
            hookId: input.hookId,
            message: `「${mutedMatch.name}」已处于屏蔽状态`,
            snapshot: await this.inspectSnapshot({ nowMs }),
          };
        }
        return {
          ok: false,
          action: 'mute',
          hookId: input.hookId,
          message: '未找到对应的 Hook，可能已被外部移除',
          snapshot: await this.inspectSnapshot({ nowMs }),
        };
      }

      if (input.action === 'restore') {
        if (mutedMatch === undefined) {
          if (activeMatch !== undefined) {
            return {
              ok: true,
              action: 'restore',
              hookId: input.hookId,
              message: `「${activeMatch.item.name}」已处于启用状态`,
              snapshot: await this.inspectSnapshot({ nowMs }),
            };
          }
          return {
            ok: false,
            action: 'restore',
            hookId: input.hookId,
            message: '未在暂存记录中找到该 Hook，无法恢复',
            snapshot: await this.inspectSnapshot({ nowMs }),
          };
        }
        const restoreErr = this.applyRestore(mutedMatch, mutedFile);
        if (restoreErr !== undefined) {
          return {
            ok: false,
            action: 'restore',
            hookId: input.hookId,
            message: restoreErr,
            snapshot: await this.inspectSnapshot({ nowMs }),
          };
        }
        return {
          ok: true,
          action: 'restore',
          hookId: input.hookId,
          message: `已恢复「${mutedMatch.name}」到原配置`,
          snapshot: await this.inspectSnapshot({ nowMs }),
        };
      }

      // action === 'uninstall'
      if (activeMatch !== undefined) {
        if (activeMatch.item.isVigil) {
          return {
            ok: false,
            action: 'uninstall',
            hookId: input.hookId,
            message: VIGIL_MUTE_DENIED_MSG,
            snapshot: await this.inspectSnapshot({ nowMs }),
          };
        }
        this.applyUninstallFromActive(activeMatch, mutedFile, nowMs);
        return {
          ok: true,
          action: 'uninstall',
          hookId: input.hookId,
          message: '已卸载并备份至 ~/.vigil/backups/hooks/',
          snapshot: await this.inspectSnapshot({ nowMs }),
        };
      }

      if (mutedMatch !== undefined) {
        this.applyUninstallFromMuted(mutedMatch, mutedFile, nowMs);
        return {
          ok: true,
          action: 'uninstall',
          hookId: input.hookId,
          message: '已卸载并备份至 ~/.vigil/backups/hooks/',
          snapshot: await this.inspectSnapshot({ nowMs }),
        };
      }

      return {
        ok: false,
        action: 'uninstall',
        hookId: input.hookId,
        message: '未找到对应的 Hook，可能已被外部移除',
        snapshot: await this.inspectSnapshot({ nowMs }),
      };
    });
  }

  // --------------------------------------------------------------------------
  // 扫描全本机 Hook
  // --------------------------------------------------------------------------

  private scanAllActiveHooks(): ActiveHookDescriptor[] {
    const out: ActiveHookDescriptor[] = [];

    // 1. Antigravity 用户配置
    this.scanAntigravityHooksFile(join(this.geminiConfigDir, 'hooks.json'), undefined, out);

    // 2. Antigravity 插件 Hook
    const agyPluginsDir = join(this.geminiConfigDir, 'plugins');
    try {
      const entries = readdirSync(agyPluginsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const pluginDir = join(agyPluginsDir, entry.name);
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            isDir = statSync(pluginDir).isDirectory();
          } catch {
            continue;
          }
        }
        if (!isDir) continue;
        this.scanAntigravityHooksFile(join(pluginDir, 'hooks.json'), entry.name, out);
      }
    } catch {
      // plugins dir absent or unreadable
    }

    // 3. Claude Code 用户配置 & 插件
    this.scanEventMapConfig({
      agentType: 'claude-code',
      configPath: join(this.claudeRoot, 'settings.json'),
      expectedMode: 'settings_hooks',
      originKind: 'user_config',
      out,
    });

    const claudePluginsDir = join(this.claudeRoot, 'plugins');
    const claudePluginHookFiles: string[] = [];
    walkPluginHooksJson(claudePluginsDir, 0, 3, claudePluginHookFiles);
    for (const hooksFile of claudePluginHookFiles) {
      this.scanEventMapConfig({
        agentType: 'claude-code',
        configPath: hooksFile,
        expectedMode: 'hooks_json_auto',
        originKind: 'plugin',
        pluginName: deriveClaudePluginName(claudePluginsDir, hooksFile),
        out,
      });
    }

    // 4. Codex
    this.scanEventMapConfig({
      agentType: 'codex',
      configPath: join(this.codexRoot, 'hooks.json'),
      expectedMode: 'hooks_json_auto',
      originKind: 'user_config',
      out,
    });

    // 5. WorkBuddy
    this.scanEventMapConfig({
      agentType: 'workbuddy',
      configPath: join(this.workBuddyRoot, 'settings.json'),
      expectedMode: 'settings_hooks',
      originKind: 'user_config',
      out,
    });

    // 6. DSH
    this.scanEventMapConfig({
      agentType: 'dsh',
      configPath: join(this.dshRoot, 'hooks.json'),
      expectedMode: 'hooks_json_auto',
      originKind: 'user_config',
      out,
    });

    // 7. Copilot
    this.scanCopilotHooksDir(out);

    // 8. Pi 扩展
    this.scanPiExtensionsDir(out);

    return out;
  }

  private scanAntigravityHooksFile(
    configPath: string,
    pluginName: string | undefined,
    out: ActiveHookDescriptor[],
  ): void {
    const rootObj = readJsoncSafe(configPath);
    if (rootObj === undefined) return;

    const displayConfigPath = formatDisplayPath(configPath, this.homeDir);

    for (const [groupKey, rawGroupVal] of Object.entries(rootObj)) {
      const groupObj = asPlainObject(rawGroupVal);
      if (groupObj === undefined) continue;

      const hasEventArray = Object.values(groupObj).some((val) => Array.isArray(val));
      if (!hasEventArray) continue;

      const events: string[] = [];
      const eventMapForExtract: Record<string, unknown> = {};
      let fallbackEntryCount = 0;

      for (const [k, v] of Object.entries(groupObj)) {
        if (Array.isArray(v)) {
          eventMapForExtract[k] = v;
          if (v.length > 0) {
            events.push(k);
            fallbackEntryCount += v.length;
          }
        }
      }

      if (events.length === 0) {
        for (const [k, v] of Object.entries(groupObj)) {
          if (Array.isArray(v)) events.push(k);
        }
      }

      const extracted = extractEventCommandsFromMap(eventMapForExtract);
      const commands = extracted.map((e) => e.command);
      const matchers = deduplicateStrings(
        extracted.map((e) => e.matcher).filter((m): m is string => m !== undefined),
      );

      const isVigil = groupKey === 'agent-pulse' || commands.some(isVigilCommand);
      const originKind: LocalHookOriginKind = isVigil
        ? 'vigil'
        : pluginName !== undefined
          ? 'plugin'
          : 'user_config';
      const name = isVigil ? 'Vigil (agent-pulse)' : groupKey;
      const commandPreview = formatCommandPreview(commands);
      const firstScriptPath = extracted
        .map((e) => extractScriptPathFromCommand(e.command, this.homeDir))
        .find((p) => p !== undefined);
      const entryCount = extracted.length > 0 ? extracted.length : fallbackEntryCount;

      let note: string | undefined;
      if (!isVigil && pluginName !== undefined) {
        note = '来自 Antigravity 插件，插件升级时可能重新写入';
      } else if (!isVigil && groupObj.enabled === false) {
        note = '配置中标记 enabled: false，建议屏蔽以彻底移除生效入口';
      }

      const id = computeLocalHookId('antigravity', configPath, groupKey);
      const { riskLevel, conflicts } = classifyLocalHookConflicts({
        isVigil,
        status: 'active',
        name,
        pluginName,
        commandPreview,
        scriptPath: firstScriptPath,
        events,
      });

      out.push({
        logicalKey: groupKey,
        payload: {
          kind: 'named_group',
          groupKey,
          groupData: deepCloneJson(groupObj),
        },
        item: {
          id,
          name,
          agentType: 'antigravity',
          originKind,
          ...(pluginName === undefined ? {} : { pluginName }),
          status: 'active',
          isVigil,
          events,
          matchers,
          commandPreview,
          ...(firstScriptPath === undefined ? {} : { scriptPath: firstScriptPath }),
          configPath,
          displayConfigPath,
          entryCount,
          riskLevel,
          conflicts,
          canMute: !isVigil,
          canUninstall: !isVigil,
          ...(note === undefined ? {} : { note }),
        },
      });
    }
  }

  private scanEventMapConfig(params: {
    readonly agentType: LocalHookAgentId;
    readonly configPath: string;
    readonly expectedMode: 'settings_hooks' | 'hooks_json_auto';
    readonly originKind: 'user_config' | 'plugin';
    readonly pluginName?: string;
    readonly out: ActiveHookDescriptor[];
  }): void {
    const rootObj = readJsoncSafe(params.configPath);
    if (rootObj === undefined) return;

    let containerKind: EventMapContainerKind;
    let eventMap: Record<string, unknown> | undefined;

    if (params.expectedMode === 'settings_hooks') {
      eventMap = asPlainObject(rootObj.hooks);
      containerKind = 'settings_hooks';
    } else {
      const nestedHooks = asPlainObject(rootObj.hooks);
      if (nestedHooks !== undefined) {
        eventMap = nestedHooks;
        containerKind = 'hooks_json_nested';
      } else {
        eventMap = rootObj;
        containerKind = 'hooks_json_top_level';
      }
    }

    if (eventMap === undefined) return;

    const extracted = extractEventCommandsFromMap(eventMap);
    if (extracted.length === 0) return;

    interface GroupBucket {
      readonly logicalKey: string;
      readonly name: string;
      readonly isVigil: boolean;
      readonly scriptPath?: string;
      readonly events: string[];
      readonly matchers: string[];
      readonly commands: string[];
      readonly items: StashedEventMapEntry[];
    }

    const buckets = new Map<string, GroupBucket>();

    for (const entry of extracted) {
      const identity = deriveCommandLogicalIdentity(
        entry.command,
        this.homeDir,
        params.pluginName,
      );
      let bucket = buckets.get(identity.logicalKey);
      if (bucket === undefined) {
        bucket = {
          logicalKey: identity.logicalKey,
          name: identity.name,
          isVigil: identity.isVigil,
          ...(identity.scriptPath === undefined ? {} : { scriptPath: identity.scriptPath }),
          events: [],
          matchers: [],
          commands: [],
          items: [],
        };
        buckets.set(identity.logicalKey, bucket);
      }

      if (!bucket.events.includes(entry.eventName)) {
        bucket.events.push(entry.eventName);
      }
      if (entry.matcher !== undefined && !bucket.matchers.includes(entry.matcher)) {
        bucket.matchers.push(entry.matcher);
      }
      bucket.commands.push(entry.command);
      bucket.items.push({
        eventName: entry.eventName,
        ...(entry.matcher === undefined ? {} : { matcher: entry.matcher }),
        entryFormat: entry.entryFormat,
        hookEntry: deepCloneJson(entry.rawEntry),
      });
    }

    const displayConfigPath = formatDisplayPath(params.configPath, this.homeDir);

    for (const bucket of buckets.values()) {
      const originKind: LocalHookOriginKind = bucket.isVigil ? 'vigil' : params.originKind;
      const commandPreview = formatCommandPreview(bucket.commands);
      const id = computeLocalHookId(params.agentType, params.configPath, bucket.logicalKey);
      const { riskLevel, conflicts } = classifyLocalHookConflicts({
        isVigil: bucket.isVigil,
        status: 'active',
        name: bucket.name,
        pluginName: params.pluginName,
        commandPreview,
        scriptPath: bucket.scriptPath,
        events: bucket.events,
      });

      const note =
        !bucket.isVigil && params.originKind === 'plugin'
          ? '来自插件目录，插件更新时可能重新生成'
          : undefined;

      params.out.push({
        logicalKey: bucket.logicalKey,
        payload: {
          kind: 'event_map',
          containerKind,
          items: bucket.items,
        },
        item: {
          id,
          name: bucket.name,
          agentType: params.agentType,
          originKind,
          ...(params.pluginName === undefined ? {} : { pluginName: params.pluginName }),
          status: 'active',
          isVigil: bucket.isVigil,
          events: bucket.events,
          matchers: bucket.matchers,
          commandPreview,
          ...(bucket.scriptPath === undefined ? {} : { scriptPath: bucket.scriptPath }),
          configPath: params.configPath,
          displayConfigPath,
          entryCount: bucket.items.length,
          riskLevel,
          conflicts,
          canMute: !bucket.isVigil,
          canUninstall: !bucket.isVigil,
          ...(note === undefined ? {} : { note }),
        },
      });
    }
  }

  private scanCopilotHooksDir(out: ActiveHookDescriptor[]): void {
    const hooksDir = join(this.copilotRoot, 'hooks');
    let entries;
    try {
      entries = readdirSync(hooksDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      const configPath = join(hooksDir, entry.name);
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          isFile = statSync(configPath).isFile();
        } catch {
          continue;
        }
      }
      if (!isFile) continue;

      const rawContent = readTextSafe(configPath);
      if (rawContent === undefined) continue;

      let rootObj: Record<string, unknown>;
      try {
        rootObj = parseJsoncObject(rawContent, configPath);
      } catch {
        continue;
      }

      const nestedHooks = asPlainObject(rootObj.hooks);
      const eventMap = nestedHooks ?? rootObj;
      const extracted = extractEventCommandsFromMap(eventMap);
      const events = deduplicateStrings(
        extracted.length > 0
          ? extracted.map((e) => e.eventName)
          : Object.entries(eventMap)
              .filter(([, v]) => Array.isArray(v))
              .map(([k]) => k),
      );
      if (events.length === 0 && extracted.length === 0) continue;

      const commands = extracted.map((e) => e.command);
      const matchers = deduplicateStrings(
        extracted.map((e) => e.matcher).filter((m): m is string => m !== undefined),
      );
      const isVigil = entry.name === 'vigil.json' || commands.some(isVigilCommand);
      const originKind: LocalHookOriginKind = isVigil ? 'vigil' : 'user_config';
      const name = isVigil ? 'Vigil (copilot-hook)' : entry.name;
      const commandPreview = formatCommandPreview(commands);
      const firstScriptPath = extracted
        .map((e) => extractScriptPathFromCommand(e.command, this.homeDir))
        .find((p) => p !== undefined);

      const id = computeLocalHookId('copilot', configPath, entry.name);
      const displayConfigPath = formatDisplayPath(configPath, this.homeDir);
      const { riskLevel, conflicts } = classifyLocalHookConflicts({
        isVigil,
        status: 'active',
        name,
        commandPreview,
        scriptPath: firstScriptPath,
        events,
      });

      out.push({
        logicalKey: entry.name,
        payload: {
          kind: 'copilot_file',
          rawContent,
        },
        item: {
          id,
          name,
          agentType: 'copilot',
          originKind,
          status: 'active',
          isVigil,
          events,
          matchers,
          commandPreview,
          ...(firstScriptPath === undefined ? {} : { scriptPath: firstScriptPath }),
          configPath,
          displayConfigPath,
          entryCount: extracted.length,
          riskLevel,
          conflicts,
          canMute: !isVigil,
          canUninstall: !isVigil,
        },
      });
    }
  }

  private scanPiExtensionsDir(out: ActiveHookDescriptor[]): void {
    let entries;
    try {
      entries = readdirSync(this.piExtensionsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(this.piExtensionsDir, entry.name);

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = statSync(fullPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }

      if (!isDir && !(isFile && PI_EXTENSION_FILE_RE.test(entry.name))) {
        continue;
      }

      const lower = entry.name.toLowerCase();
      const isVigil = entry.name === 'agent-pulse-beacon.ts' || lower.includes('agent-pulse');
      const originKind: LocalHookOriginKind = isVigil ? 'vigil' : 'pi_extension';
      const displayConfigPath = formatDisplayPath(fullPath, this.homeDir);
      const id = computeLocalHookId('pi', fullPath, entry.name);
      const events = ['pi_extension'];
      const { riskLevel, conflicts } = classifyLocalHookConflicts({
        isVigil,
        status: 'active',
        name: entry.name,
        commandPreview: displayConfigPath,
        scriptPath: fullPath,
        events,
      });

      out.push({
        logicalKey: entry.name,
        payload: {
          kind: 'pi_extension',
          entryName: entry.name,
          isDirectory: isDir,
          stashPath: join(this.mutedPiExtensionsDir, `${id}-${entry.name}`),
        },
        item: {
          id,
          name: entry.name,
          agentType: 'pi',
          originKind,
          status: 'active',
          isVigil,
          events,
          matchers: [],
          commandPreview: displayConfigPath,
          scriptPath: fullPath,
          configPath: fullPath,
          displayConfigPath,
          entryCount: 1,
          riskLevel,
          conflicts,
          canMute: !isVigil,
          canUninstall: !isVigil,
        },
      });
    }
  }

  // --------------------------------------------------------------------------
  // 状态存储读写 & 屏蔽 / 恢复 / 卸载实现
  // --------------------------------------------------------------------------

  private readMutedHooksFile(): MutedHooksFile {
    const obj = readJsoncSafe(this.mutedHooksPath);
    if (obj === undefined) {
      return { version: 1, entries: {} };
    }
    const rawEntries = asPlainObject(obj.entries);
    if (rawEntries === undefined) {
      return { version: 1, entries: {} };
    }
    const entries: Record<string, MutedHookStashRecord> = {};
    for (const [k, v] of Object.entries(rawEntries)) {
      const rec = asPlainObject(v);
      if (
        rec !== undefined &&
        typeof rec.hookId === 'string' &&
        typeof rec.configPath === 'string' &&
        asPlainObject(rec.payload) !== undefined
      ) {
        entries[k] = v as MutedHookStashRecord;
      }
    }
    return { version: 1, entries };
  }

  private writeMutedHooksFile(file: MutedHooksFile): void {
    atomicWriteJsonSync(this.mutedHooksPath, file, 0o600);
  }

  private applyMute(
    descriptor: ActiveHookDescriptor,
    mutedFile: MutedHooksFile,
    nowMs: number,
  ): void {
    const { item, logicalKey, payload } = descriptor;
    const record: MutedHookStashRecord = {
      hookId: item.id,
      name: item.name,
      agentType: item.agentType,
      originKind: item.originKind,
      ...(item.pluginName === undefined ? {} : { pluginName: item.pluginName }),
      isVigil: false,
      events: item.events,
      matchers: item.matchers,
      commandPreview: item.commandPreview,
      ...(item.scriptPath === undefined ? {} : { scriptPath: item.scriptPath }),
      configPath: item.configPath,
      displayConfigPath: item.displayConfigPath,
      entryCount: item.entryCount,
      ...(item.note === undefined ? {} : { note: item.note }),
      mutedAt: nowMs,
      logicalKey,
      payload,
    };

    // 先写入 stash，再从宿主配置移除，避免中途崩溃丢失原配置
    const nextEntries = { ...mutedFile.entries, [item.id]: record };
    this.writeMutedHooksFile({ version: 1, entries: nextEntries });

    this.removeFromHostConfig(item.configPath, payload);
  }

  private removeFromHostConfig(configPath: string, payload: MutedStashPayload): void {
    if (payload.kind === 'named_group') {
      const rootObj = readJsoncSafe(configPath);
      if (rootObj === undefined) return;
      if (payload.groupKey in rootObj) {
        delete rootObj[payload.groupKey];
        atomicWriteJsonSync(configPath, rootObj);
      }
      return;
    }

    if (payload.kind === 'event_map') {
      const rootObj = readJsoncSafe(configPath);
      if (rootObj === undefined) return;

      const eventMap =
        payload.containerKind === 'hooks_json_top_level'
          ? rootObj
          : asPlainObject(rootObj.hooks);
      if (eventMap === undefined) return;

      const targetsByEvent = new Map<string, StashedEventMapEntry[]>();
      for (const item of payload.items) {
        const list = targetsByEvent.get(item.eventName) ?? [];
        list.push(item);
        targetsByEvent.set(item.eventName, list);
      }

      for (const [eventName, targets] of targetsByEvent.entries()) {
        const rawEntries = eventMap[eventName];
        if (!Array.isArray(rawEntries)) continue;

        const serializedTargets = targets.map((t) => ({
          matcher: t.matcher,
          entryFormat: t.entryFormat,
          serialized: JSON.stringify(t.hookEntry),
        }));

        const consumeMatch = (
          entryFormat: 'direct' | 'nested',
          matcher: string | undefined,
          rawCandidate: unknown,
        ): boolean => {
          const candidateStr = JSON.stringify(rawCandidate);
          const idx = serializedTargets.findIndex(
            (t) =>
              t.entryFormat === entryFormat &&
              (t.matcher ?? undefined) === (matcher ?? undefined) &&
              t.serialized === candidateStr,
          );
          if (idx >= 0) {
            serializedTargets.splice(idx, 1);
            return true;
          }
          return false;
        };

        const keptEntries: unknown[] = [];
        for (const entry of rawEntries) {
          if (typeof entry === 'string') {
            if (!consumeMatch('direct', undefined, entry)) {
              keptEntries.push(entry);
            }
            continue;
          }

          const entryObj = asPlainObject(entry);
          if (entryObj === undefined) {
            keptEntries.push(entry);
            continue;
          }

          const matcher =
            typeof entryObj.matcher === 'string' && entryObj.matcher.trim().length > 0
              ? entryObj.matcher.trim()
              : undefined;

          if (extractCommandField(entryObj) !== undefined) {
            if (consumeMatch('direct', matcher, entry)) {
              continue;
            }
          }

          if (Array.isArray(entryObj.hooks)) {
            const keptNested = entryObj.hooks.filter(
              (nested) => !consumeMatch('nested', matcher, nested),
            );
            if (keptNested.length === 0) {
              // matcher block 的 hooks 变空，移除整个 block
              continue;
            }
            if (keptNested.length !== entryObj.hooks.length) {
              keptEntries.push({ ...entryObj, hooks: keptNested });
              continue;
            }
          }

          keptEntries.push(entry);
        }

        if (keptEntries.length === 0) {
          delete eventMap[eventName];
        } else {
          eventMap[eventName] = keptEntries;
        }
      }

      atomicWriteJsonSync(configPath, rootObj);
      return;
    }

    if (payload.kind === 'copilot_file') {
      try {
        rmSync(configPath, { force: true });
      } catch {
        // ignore if already removed
      }
      return;
    }

    if (payload.kind === 'pi_extension') {
      if (existsSync(configPath)) {
        movePathWithCrossDeviceFallback(configPath, payload.stashPath);
      }
    }
  }

  private applyRestore(record: MutedHookStashRecord, mutedFile: MutedHooksFile): string | undefined {
    const { configPath, payload } = record;

    if (payload.kind === 'named_group') {
      const rootObj = readJsoncSafe(configPath) ?? {};
      rootObj[payload.groupKey] = deepCloneJson(payload.groupData);
      atomicWriteJsonSync(configPath, rootObj);
    } else if (payload.kind === 'event_map') {
      const rootObj =
        readJsoncSafe(configPath) ??
        (payload.containerKind === 'hooks_json_top_level' ? {} : { hooks: {} });

      let eventMap: Record<string, unknown>;
      if (payload.containerKind === 'hooks_json_top_level') {
        eventMap = rootObj;
      } else {
        const existingHooks = asPlainObject(rootObj.hooks);
        if (existingHooks !== undefined) {
          eventMap = existingHooks;
        } else {
          eventMap = {};
          rootObj.hooks = eventMap;
        }
      }

      for (const item of payload.items) {
        const existingArr = Array.isArray(eventMap[item.eventName])
          ? ([...(eventMap[item.eventName] as unknown[])] as unknown[])
          : [];
        const clonedEntry = deepCloneJson(item.hookEntry);
        const serializedEntry = JSON.stringify(clonedEntry);

        if (item.entryFormat === 'direct') {
          const alreadyExists = existingArr.some((e) => JSON.stringify(e) === serializedEntry);
          if (!alreadyExists) {
            existingArr.push(clonedEntry);
          }
        } else {
          const targetMatcher = item.matcher;
          let matchedBlock: Record<string, unknown> | undefined;
          for (const candidate of existingArr) {
            const candidateObj = asPlainObject(candidate);
            if (candidateObj === undefined || !Array.isArray(candidateObj.hooks)) continue;
            const candidateMatcher =
              typeof candidateObj.matcher === 'string' && candidateObj.matcher.trim().length > 0
                ? candidateObj.matcher.trim()
                : undefined;
            if (candidateMatcher === targetMatcher) {
              matchedBlock = candidateObj;
              break;
            }
          }

          if (matchedBlock !== undefined) {
            const hooksArr = matchedBlock.hooks as unknown[];
            const alreadyExists = hooksArr.some((e) => JSON.stringify(e) === serializedEntry);
            if (!alreadyExists) {
              hooksArr.push(clonedEntry);
            }
          } else {
            existingArr.push({
              ...(targetMatcher === undefined ? {} : { matcher: targetMatcher }),
              hooks: [clonedEntry],
            });
          }
        }

        eventMap[item.eventName] = existingArr;
      }

      atomicWriteJsonSync(configPath, rootObj);
    } else if (payload.kind === 'copilot_file') {
      atomicWriteTextSync(configPath, payload.rawContent);
    } else if (payload.kind === 'pi_extension') {
      if (!existsSync(payload.stashPath)) {
        return 'Pi 扩展暂存目录中未找到对应文件，无法恢复';
      }
      if (existsSync(configPath)) {
        return `原位置已存在同名扩展「${payload.entryName}」，已取消覆盖恢复`;
      }
      movePathWithCrossDeviceFallback(payload.stashPath, configPath);
    }

    const nextEntries = { ...mutedFile.entries };
    delete nextEntries[record.hookId];
    this.writeMutedHooksFile({ version: 1, entries: nextEntries });
    return undefined;
  }

  private applyUninstallFromActive(
    descriptor: ActiveHookDescriptor,
    _mutedFile: MutedHooksFile,
    nowMs: number,
  ): void {
    const { item, payload } = descriptor;
    mkdirSync(this.backupsHooksDir, { recursive: true, mode: 0o755 });

    if (payload.kind === 'pi_extension') {
      const backupTarget = join(this.backupsHooksDir, `${nowMs}-pi-${payload.entryName}`);
      if (existsSync(item.configPath)) {
        cpSync(item.configPath, backupTarget, { recursive: true });
        rmSync(item.configPath, { recursive: true, force: true });
      }
      return;
    }

    const backupTarget = join(this.backupsHooksDir, `${nowMs}-${item.id}.json`);
    atomicWriteJsonSync(
      backupTarget,
      {
        backedUpAt: nowMs,
        hookId: item.id,
        name: item.name,
        agentType: item.agentType,
        configPath: item.configPath,
        payload,
      },
      0o600,
    );

    this.removeFromHostConfig(item.configPath, payload);
  }

  private applyUninstallFromMuted(
    record: MutedHookStashRecord,
    mutedFile: MutedHooksFile,
    nowMs: number,
  ): void {
    mkdirSync(this.backupsHooksDir, { recursive: true, mode: 0o755 });

    if (record.payload.kind === 'pi_extension') {
      const backupTarget = join(this.backupsHooksDir, `${nowMs}-pi-${record.payload.entryName}`);
      if (existsSync(record.payload.stashPath)) {
        movePathWithCrossDeviceFallback(record.payload.stashPath, backupTarget);
      }
    } else {
      const backupTarget = join(this.backupsHooksDir, `${nowMs}-${record.hookId}.json`);
      atomicWriteJsonSync(
        backupTarget,
        {
          backedUpAt: nowMs,
          hookId: record.hookId,
          name: record.name,
          agentType: record.agentType,
          configPath: record.configPath,
          mutedAt: record.mutedAt,
          payload: record.payload,
        },
        0o600,
      );
    }

    const nextEntries = { ...mutedFile.entries };
    delete nextEntries[record.hookId];
    this.writeMutedHooksFile({ version: 1, entries: nextEntries });
  }
}
