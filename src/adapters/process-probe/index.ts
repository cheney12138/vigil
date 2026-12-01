import { execFile } from 'node:child_process';
import { basename } from 'node:path';

import type { ProcessProbeResult } from '../../domain/types.js';
import type { ProcessProbePort } from '../../ports/index.js';

const PS_TIMEOUT_MS = 1500;
const PS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const HIGH_CPU_THRESHOLD = 80;
const ACTIVE_BUILD_CPU_THRESHOLD = 1;
const IDLE_CPU_THRESHOLD = 1.5;

const WRAPPER_BINS = new Set([
  'sudo',
  'env',
  'time',
  'command',
  'nohup',
  'nice',
  'ionice',
  'stdbuf',
  'caffeinate',
  'exec',
  'timeout',
  'gtimeout',
]);

const SETUP_OR_SINK_BINS = new Set([
  'cd',
  'pushd',
  'popd',
  'export',
  'unset',
  'set',
  'true',
  'false',
  'echo',
  'printf',
  'head',
  'tail',
  'sort',
  'uniq',
  'wc',
  'cut',
  'tr',
  'tee',
]);

const SHELL_OR_RUNNER_BINS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'env',
  'node',
  'python',
  'python3',
  'tsx',
  'ts-node',
  'npx',
]);

const BUILD_OR_TEST_BINS = new Set([
  'swiftc',
  'swift-frontend',
  'clang',
  'clang++',
  'ld',
  'xcodebuild',
  'tsc',
  'esbuild',
  'vitest',
  'jest',
  'pytest',
  'javac',
  'rustc',
  'cargo',
  'mvn',
]);

const WAITING_STATE_PREFIX_RE = /^[SITU]/u;
const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\S+)\s+(.+?)\s*$/u;

export interface PsProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly cpuPercent: number;
  readonly state: string;
  readonly command: string;
}

interface CommandQuerySignature {
  readonly bins: readonly string[];
  readonly quotedTokens: readonly string[];
  readonly pathTokens: readonly string[];
  readonly argTokens: readonly string[];
  readonly cwd?: string;
  readonly cwdBase?: string;
}

interface ScoredMatch {
  readonly entry: PsProcessEntry;
  readonly score: number;
  readonly directBinMatch: boolean;
}

/**
 * Pure parser for `ps -axo pid=,ppid=,pcpu=,state=,command=` output.
 */
export function parsePsOutput(output: string): PsProcessEntry[] {
  const entries: PsProcessEntry[] = [];
  const lines = output.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/u, '');
    if (line.trim().length === 0) {
      continue;
    }
    const match = PS_LINE_RE.exec(line);
    if (match === null) {
      continue;
    }
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const cpuPercent = Number.parseFloat(match[3]!.replace(',', '.'));
    const state = match[4]!;
    const command = match[5]!.trim();

    if (
      !Number.isFinite(pid) ||
      !Number.isFinite(ppid) ||
      !Number.isFinite(cpuPercent) ||
      command.length === 0
    ) {
      continue;
    }

    entries.push({ pid, ppid, cpuPercent, state, command });
  }
  return entries;
}

function runPsSnapshot(): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    execFile(
      'ps',
      ['-axo', 'pid=,ppid=,pcpu=,state=,command='],
      {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C' },
      },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout));
      },
    );
  });
}

function normalizeBinName(token: string): string {
  const cleaned = token.replace(/^[({]+|[)}]+$/gu, '');
  const slash = cleaned.lastIndexOf('/');
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

function isSelfPsProcess(entry: PsProcessEntry): boolean {
  const firstToken = entry.command.split(/\s+/u, 1)[0] ?? '';
  if (normalizeBinName(firstToken) !== 'ps') {
    return false;
  }
  return (
    entry.ppid === process.pid ||
    entry.command.includes('pid=,ppid=,pcpu=,state=,command=') ||
    entry.command.includes('pid=,ppid=')
  );
}

function splitShellSegments(rawCommand: string): string[] {
  const input = rawCommand.slice(0, 4096);
  const segments: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  const push = (): void => {
    const trimmed = buf.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    buf = '';
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      buf += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    const next = input[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      push();
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      push();
      continue;
    }
    buf += ch;
  }
  push();
  return segments;
}

function tokenizePreservingQuotes(segment: string): { text: string; quoted: boolean }[] {
  const tokens: { text: string; quoted: boolean }[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let wasQuoted = false;

  const flush = (): void => {
    if (current.length > 0) {
      tokens.push({ text: current, quoted: wasQuoted });
      current = '';
      wasQuoted = false;
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      wasQuoted = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRedirectionOperator(token: string): boolean {
  return /^(?:\d*>>?|\d*<&|\d*>&|&>>?|<<?<?)$/u.test(token);
}

function isAttachedRedirection(token: string): boolean {
  return /^(?:\d*>>?|\d*<&|\d*>&|&>>?)\S+/u.test(token);
}

function buildQuerySignature(
  command: string,
  commandKey: string,
  cwd?: string,
): CommandQuerySignature {
  const bins = new Set<string>();
  const quotedTokens = new Set<string>();
  const pathTokens = new Set<string>();
  const argTokens = new Set<string>();

  const keyTokens = commandKey
    .trim()
    .split(/\s+/u)
    .filter((t) => t.length > 0);
  const keyBin = keyTokens[0];
  if (keyBin !== undefined && keyBin.toLowerCase() !== 'shell') {
    bins.add(normalizeBinName(keyBin));
  }
  for (const sub of keyTokens.slice(1)) {
    if (sub.length >= 4 && !sub.startsWith('-')) {
      argTokens.add(sub);
    }
  }

  const segments = splitShellSegments(command);
  const fallbackBins: string[] = [];

  for (const segment of segments) {
    const rawTokens = tokenizePreservingQuotes(segment);
    const cleaned: { text: string; quoted: boolean }[] = [];

    for (let i = 0; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i]!;
      if (!tok.quoted && isRedirectionOperator(tok.text)) {
        i += 1;
        continue;
      }
      if (!tok.quoted && isAttachedRedirection(tok.text)) {
        continue;
      }
      cleaned.push(tok);
    }

    let idx = 0;
    while (idx < cleaned.length) {
      const tok = cleaned[idx]!;
      if (!tok.quoted && isEnvAssignment(tok.text)) {
        idx += 1;
        continue;
      }
      const lower = normalizeBinName(tok.text);
      if (WRAPPER_BINS.has(lower)) {
        idx += 1;
        while (idx < cleaned.length && cleaned[idx]!.text.startsWith('-')) {
          idx += 1;
        }
        if ((lower === 'timeout' || lower === 'gtimeout') && idx < cleaned.length) {
          if (/^\d+(?:\.\d+)?[smhd]?$/iu.test(cleaned[idx]!.text)) {
            idx += 1;
          }
        }
        continue;
      }
      break;
    }

    const head = cleaned[idx];
    if (head !== undefined) {
      const bin = normalizeBinName(head.text);
      if (bin.length > 0) {
        if (SETUP_OR_SINK_BINS.has(bin)) {
          fallbackBins.push(bin);
        } else {
          bins.add(bin);
        }
      }
    }

    for (let i = idx; i < cleaned.length; i += 1) {
      const tok = cleaned[i]!;
      const text = tok.text.trim();
      if (text.length < 4) {
        continue;
      }
      if (!tok.quoted && text.startsWith('-')) {
        continue;
      }
      if (tok.quoted) {
        quotedTokens.add(text);
      }
      if (text.includes('/')) {
        const normalizedPath = text.replace(/\/+$/u, '');
        if (normalizedPath.length >= 4 && normalizedPath !== '/dev/null') {
          pathTokens.add(normalizedPath);
          for (const seg of normalizedPath.split('/')) {
            if (seg.length >= 4) {
              argTokens.add(seg);
            }
          }
        }
      } else if (i > idx || tok.quoted) {
        argTokens.add(text);
      }
    }
  }

  if (bins.size === 0) {
    for (const fb of fallbackBins) {
      bins.add(fb);
    }
  }

  const trimmedCwd = cwd?.trim();
  const normalizedCwd =
    trimmedCwd !== undefined && trimmedCwd.length >= 4
      ? trimmedCwd.replace(/\/+$/u, '')
      : undefined;
  const cwdBase =
    normalizedCwd !== undefined && basename(normalizedCwd).length >= 4
      ? basename(normalizedCwd)
      : undefined;

  return {
    bins: [...bins],
    quotedTokens: [...quotedTokens],
    pathTokens: [...pathTokens],
    argTokens: [...argTokens],
    ...(normalizedCwd === undefined ? {} : { cwd: normalizedCwd }),
    ...(cwdBase === undefined ? {} : { cwdBase }),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function containsWholeToken(haystack: string, needle: string): boolean {
  const escaped = escapeRegExp(needle);
  return new RegExp(`(?:^|[\\s/"'=])${escaped}(?:$|[\\s/"':,])`, 'u').test(haystack);
}

function scoreProcessEntry(
  entry: PsProcessEntry,
  sig: CommandQuerySignature,
): ScoredMatch | undefined {
  const psTokens = entry.command.split(/\s+/u).filter((t) => t.length > 0);
  if (psTokens.length === 0) {
    return undefined;
  }

  const entryBin = normalizeBinName(psTokens[0]!);
  let score = 0;
  let directBinMatch = false;
  let matchedBin = false;
  let matchedHighToken = false;

  if (sig.bins.includes(entryBin)) {
    score += 60;
    directBinMatch = true;
    matchedBin = true;
  } else if (SHELL_OR_RUNNER_BINS.has(entryBin)) {
    const hasChildBinInArgs = psTokens
      .slice(1)
      .some((tok) => sig.bins.includes(normalizeBinName(tok)));
    if (hasChildBinInArgs) {
      score += 35;
      matchedBin = true;
    }
  }

  if (!matchedBin) {
    for (const bin of sig.bins) {
      if (containsWholeToken(entry.command, bin)) {
        score += 25;
        matchedBin = true;
        break;
      }
    }
  }

  for (const q of sig.quotedTokens) {
    if (entry.command.includes(q)) {
      score += 40;
      matchedHighToken = true;
    }
  }

  for (const pathTok of sig.pathTokens) {
    if (entry.command.includes(pathTok)) {
      score += 30;
      matchedHighToken = true;
    }
  }

  for (const argTok of sig.argTokens) {
    if (entry.command.includes(argTok)) {
      score += argTok.length >= 6 ? 18 : 12;
      if (argTok.length >= 6) {
        matchedHighToken = true;
      }
    }
  }

  if (!matchedBin && !matchedHighToken) {
    return undefined;
  }

  if (sig.cwd !== undefined && entry.command.includes(sig.cwd)) {
    score += 10;
  } else if (sig.cwdBase !== undefined && entry.command.includes(sig.cwdBase)) {
    score += 5;
  }

  return { entry, score, directBinMatch };
}

function findBestMatch(
  entries: readonly PsProcessEntry[],
  sig: CommandQuerySignature,
): PsProcessEntry | undefined {
  let best: ScoredMatch | undefined;

  for (const entry of entries) {
    if (entry.pid === process.pid || isSelfPsProcess(entry)) {
      continue;
    }
    const candidate = scoreProcessEntry(entry, sig);
    if (candidate === undefined) {
      continue;
    }
    if (best === undefined) {
      best = candidate;
      continue;
    }
    if (candidate.score !== best.score) {
      if (candidate.score > best.score) {
        best = candidate;
      }
      continue;
    }
    if (candidate.directBinMatch !== best.directBinMatch) {
      if (candidate.directBinMatch) {
        best = candidate;
      }
      continue;
    }
    if (candidate.entry.cpuPercent !== best.entry.cpuPercent) {
      if (candidate.entry.cpuPercent > best.entry.cpuPercent) {
        best = candidate;
      }
      continue;
    }
    if (candidate.entry.pid > best.entry.pid) {
      best = candidate;
    }
  }

  return best?.entry;
}

function collectSubtree(
  root: PsProcessEntry,
  entries: readonly PsProcessEntry[],
): PsProcessEntry[] {
  const childrenByPpid = new Map<number, PsProcessEntry[]>();
  for (const entry of entries) {
    let list = childrenByPpid.get(entry.ppid);
    if (list === undefined) {
      list = [];
      childrenByPpid.set(entry.ppid, list);
    }
    list.push(entry);
  }

  const subtree: PsProcessEntry[] = [];
  const visited = new Set<number>([root.pid]);
  const queue: PsProcessEntry[] = [root];

  while (queue.length > 0) {
    const current = queue.shift()!;
    subtree.push(current);
    const children = childrenByPpid.get(current.pid);
    if (children === undefined) {
      continue;
    }
    for (const child of children) {
      if (!visited.has(child.pid)) {
        visited.add(child.pid);
        queue.push(child);
      }
    }
  }

  return subtree;
}

function detectBuildOrTestBin(command: string): string | undefined {
  const tokens = command.split(/\s+/u).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return undefined;
  }
  const execBin = normalizeBinName(tokens[0]!);
  if (BUILD_OR_TEST_BINS.has(execBin)) {
    return execBin;
  }
  if (execBin === 'node' || execBin === 'python' || execBin === 'python3' || execBin === 'tsx') {
    for (let i = 1; i < Math.min(tokens.length, 4); i += 1) {
      const tok = tokens[i]!;
      if (tok.startsWith('-')) {
        continue;
      }
      const scriptBin = normalizeBinName(tok).replace(/\.(?:m?js|cjs|py)$/u, '');
      if (BUILD_OR_TEST_BINS.has(scriptBin)) {
        return scriptBin;
      }
      break;
    }
  }
  return undefined;
}

function formatProcessBin(command: string): string {
  const first = command.split(/\s+/u, 1)[0] ?? '';
  const name = normalizeBinName(first);
  return name.length > 0 ? name : 'process';
}

function evaluateSubtree(
  matched: PsProcessEntry,
  subtree: readonly PsProcessEntry[],
): ProcessProbeResult {
  const buildMatches: { readonly entry: PsProcessEntry; readonly bin: string }[] = [];
  let hottest = matched;
  let maxSubtreeCpu = matched.cpuPercent;

  for (const proc of subtree) {
    if (proc.cpuPercent > hottest.cpuPercent) {
      hottest = proc;
    }
    if (proc.cpuPercent > maxSubtreeCpu) {
      maxSubtreeCpu = proc.cpuPercent;
    }
    const buildBin = detectBuildOrTestBin(proc.command);
    if (buildBin !== undefined) {
      buildMatches.push({ entry: proc, bin: buildBin });
    }
  }

  const hasActiveBuild =
    buildMatches.some((item) => item.entry.cpuPercent > ACTIVE_BUILD_CPU_THRESHOLD) ||
    buildMatches.length >= 2;
  if (hasActiveBuild) {
    let hottestBuild = buildMatches[0]!;
    for (let i = 1; i < buildMatches.length; i += 1) {
      if (buildMatches[i]!.entry.cpuPercent > hottestBuild.entry.cpuPercent) {
        hottestBuild = buildMatches[i]!;
      }
    }
    const uniqueBins = [...new Set(buildMatches.map((item) => item.bin))].slice(0, 3).join(', ');
    return {
      verdict: 'active_build_tree',
      pid: hottestBuild.entry.pid,
      cpuPercent: hottestBuild.entry.cpuPercent,
      state: hottestBuild.entry.state,
      detail: `活跃编译/测试进程 (${uniqueBins}) · CPU ${hottestBuild.entry.cpuPercent.toFixed(1)}% · pid ${hottestBuild.entry.pid}`,
    };
  }

  if (hottest.cpuPercent >= HIGH_CPU_THRESHOLD) {
    const procBin = formatProcessBin(hottest.command);
    return {
      verdict: 'cpu_spin_runaway',
      pid: hottest.pid,
      cpuPercent: hottest.cpuPercent,
      state: hottest.state,
      detail: `CPU ${hottest.cpuPercent.toFixed(1)}% · pid ${hottest.pid} (${procBin})`,
    };
  }

  if (
    matched.cpuPercent <= IDLE_CPU_THRESHOLD &&
    maxSubtreeCpu <= IDLE_CPU_THRESHOLD &&
    WAITING_STATE_PREFIX_RE.test(matched.state)
  ) {
    return {
      verdict: 'waiting_io_or_input',
      pid: matched.pid,
      cpuPercent: matched.cpuPercent,
      state: matched.state,
      detail: `CPU ${matched.cpuPercent.toFixed(1)}% · 状态 ${matched.state} · pid ${matched.pid}`,
    };
  }

  return { verdict: 'not_found' };
}

/**
 * On-demand macOS OS process probe adapter using `ps -axo pid=,ppid=,pcpu=,state=,command=`.
 *
 * Strictly read-only, non-polling, and fail-safe (never throws).
 */
export class MacOsProcessProbeAdapter implements ProcessProbePort {
  async probeCommand(input: {
    readonly command: string;
    readonly commandKey: string;
    readonly cwd?: string;
  }): Promise<ProcessProbeResult> {
    try {
      const command = typeof input.command === 'string' ? input.command : '';
      const commandKey = typeof input.commandKey === 'string' ? input.commandKey : '';
      if (command.trim().length === 0 && commandKey.trim().length === 0) {
        return { verdict: 'not_found' };
      }

      const rawPs = await runPsSnapshot();
      if (rawPs === undefined || rawPs.trim().length === 0) {
        return { verdict: 'not_found' };
      }

      const entries = parsePsOutput(rawPs);
      if (entries.length === 0) {
        return { verdict: 'not_found' };
      }

      const signature = buildQuerySignature(command, commandKey, input.cwd);
      if (
        signature.bins.length === 0 &&
        signature.quotedTokens.length === 0 &&
        signature.pathTokens.length === 0 &&
        signature.argTokens.length === 0
      ) {
        return { verdict: 'not_found' };
      }

      const matched = findBestMatch(entries, signature);
      if (matched === undefined) {
        return { verdict: 'not_found' };
      }

      const subtree = collectSubtree(matched, entries);
      return evaluateSubtree(matched, subtree);
    } catch {
      return { verdict: 'not_found' };
    }
  }
}
