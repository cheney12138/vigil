import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';

import type {
  ProcessBlockingKind,
  ProcessProbeResult,
  ProcessProbeSample,
} from '../../domain/types.js';
import type { ProcessProbePort } from '../../ports/index.js';

const PS_TIMEOUT_MS = 1500;
const LSOF_TIMEOUT_MS = 1500;
const PS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const HIGH_CPU_THRESHOLD = 80;
const ACTIVE_BUILD_CPU_THRESHOLD = 1;
const IDLE_CPU_THRESHOLD = 1.5;
const MIN_CPU_TIME_PROGRESS_MS = 20;
const LONG_INTERVAL_DUTY_GATE_MS = 10_000;
const MIN_LONG_INTERVAL_CPU_DUTY_CYCLE = 0.025; // >= 2.5% average CPU over >= 10s sample intervals
const MAX_LSOF_INSPECT_PIDS = 12;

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
  'source',
  '.',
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
  'xcodegen',
  'swift',
  'codesign',
  'hdiutil',
  'ditto',
  'sign_update',
  'make',
  'cmake',
  'ninja',
  'tsc',
  'esbuild',
  'vitest',
  'jest',
  'pytest',
  'javac',
  'rustc',
  'cargo',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
  'kotlinc',
  'scalac',
  'sbt',
  'bazel',
  'go',
  'mcak',
  'webpack',
  'metro',
  'rollup',
  'rspack',
  'tsup',
  'turbo',
  'parcel',
  'babel',
]);

const DIRECT_BUILD_TEST_LINT_DEV_BINS = new Set([
  ...BUILD_OR_TEST_BINS,
  'gcc',
  'g++',
  'meson',
  'buck2',
  'ant',
  'webpack',
  'vite',
  'rollup',
  'parcel',
  'turbopack',
  'swc',
  'babel',
  'mocha',
  'ava',
  'tap',
  'playwright',
  'cypress',
  'unittest',
  'nosetests',
  'rspec',
  'phpunit',
  'eslint',
  'oxlint',
  'biome',
  'prettier',
  'stylelint',
  'tslint',
  'ruff',
  'flake8',
  'pylint',
  'mypy',
  'pyright',
  'rubocop',
  'golangci-lint',
  'shellcheck',
  'hadolint',
]);

const DISALLOWED_FALLBACK_BINS = new Set([
  'rm',
  'rmdir',
  'mv',
  'cp',
  'chmod',
  'chown',
  'chgrp',
  'ln',
  'dd',
  'truncate',
  'git',
  'gh',
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'ftp',
  'nc',
  'ncat',
  'socat',
  'telnet',
  'sudo',
  'su',
  'doas',
  'kill',
  'pkill',
  'killall',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'ansible',
]);

const PACKAGE_MANAGER_BINS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PACKAGE_EXEC_BINS = new Set(['npx', 'pnpx', 'bunx']);
const CONTROL_FLOW_PREFIX_TOKENS = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
  '{',
]);
const SHELL_SYNTAX_NOOP_BINS = new Set([
  'for',
  'done',
  'fi',
  'case',
  'esac',
  'in',
  'function',
  'select',
  '}',
  ')',
]);
const NODE_CLI_BUILD_SUBCOMMANDS = new Set([
  'build',
  'test',
  'check',
  'verify',
  'lint',
  'typecheck',
  'sync',
  'index',
  'analyze',
  'release',
  'package',
  'dev',
  'bundle',
  'compile',
  'audit',
  'migrate',
]);
const DIRECT_SCRIPT_EXEC_RE = /\.(?:mjs|js|cjs|ts|mts|py|sh)$/iu;
const BUILD_SCRIPT_NAME_RE =
  /^(?:build|test|t|tst|lint|typecheck|type[-_]?check|check|dev|serve|preview|watch|compile|verify|format|e2e|unit|integration|ci)(?:$|[:_-])/iu;
const BUILD_SHELL_SCRIPT_RE =
  /(?:^|\/)(?:build|test|dev|check|lint|compile|typecheck|verify)(?:[-_][A-Za-z0-9]+)*\.sh$/iu;

const SHELL_SCRIPT_EXEC_RE =
  /(?:^|\/)(?:bash|sh|zsh|dash)\s+(?:-[A-Za-z]+\s+)*([^\s-][^\s]*\.sh)(?:\s|$)/u;
const MAX_LSOF_CWD_CANDIDATE_PIDS = 40;

const WAITING_STATE_PREFIX_RE = /^[SITUZ]/u;
const PS_LINE_5_RE = /^\s*(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\S+)\s+(.+?)\s*$/u;
const PS_LINE_7_RE = /^\s*(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/u;

export interface PsProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly cpuPercent: number;
  readonly state: string;
  readonly command: string;
  readonly cpuTimeMs?: number;
  readonly tty?: string;
}

export interface LsofInspectSummary {
  readonly cwds: readonly string[];
  readonly cwdByPid: ReadonlyMap<number, string>;
  readonly hasTtyOpen: boolean;
  readonly hasStdinPipe: boolean;
  readonly hasAnyIpSocket: boolean;
  readonly establishedSockets: readonly string[];
  readonly synOrHalfCloseSockets: readonly string[];
  readonly stdoutFileBytes?: number;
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

function parseFracMs(frac: string | undefined): number {
  if (frac === undefined || frac.length === 0) {
    return 0;
  }
  const value = Number.parseFloat(`0.${frac}`);
  return Number.isFinite(value) ? Math.round(value * 1000) : 0;
}

/**
 * Pure parser for `ps -o time=` cumulative CPU time strings across macOS / BSD / Linux formats:
 * - `MM:SS.cc` (macOS default, e.g. `0:01.23`, `12:34.56`)
 * - `HH:MM:SS` (e.g. `01:02:03`)
 * - `D-HH:MM:SS` (e.g. `1-00:00:05`)
 * - `MM:SS` (without fractional seconds)
 */
export function parsePsCpuTimeMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const dayMatch = /^(\d+)-(\d{1,2}):([0-5]\d):([0-5]\d)(?:\.(\d+))?$/u.exec(trimmed);
  if (dayMatch !== null) {
    const days = Number.parseInt(dayMatch[1]!, 10);
    const hours = Number.parseInt(dayMatch[2]!, 10);
    const minutes = Number.parseInt(dayMatch[3]!, 10);
    const seconds = Number.parseInt(dayMatch[4]!, 10);
    if (hours >= 24) {
      return undefined;
    }
    return (days * 86400 + hours * 3600 + minutes * 60 + seconds) * 1000 + parseFracMs(dayMatch[5]);
  }

  const hmsMatch = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d+))?$/u.exec(trimmed);
  if (hmsMatch !== null) {
    const hours = Number.parseInt(hmsMatch[1]!, 10);
    const minutes = Number.parseInt(hmsMatch[2]!, 10);
    const seconds = Number.parseInt(hmsMatch[3]!, 10);
    return (hours * 3600 + minutes * 60 + seconds) * 1000 + parseFracMs(hmsMatch[4]);
  }

  const msMatch = /^(\d+):([0-5]\d)(?:\.(\d+))?$/u.exec(trimmed);
  if (msMatch !== null) {
    const minutes = Number.parseInt(msMatch[1]!, 10);
    const seconds = Number.parseInt(msMatch[2]!, 10);
    return (minutes * 60 + seconds) * 1000 + parseFracMs(msMatch[3]);
  }

  return undefined;
}

/**
 * Pure parser for `ps -axo pid=,ppid=,pcpu=,time=,tty=,state=,command=` output
 * (backward-compatible with legacy 5-column `pid=,ppid=,pcpu=,state=,command=`).
 */
export function parsePsOutput(output: string): PsProcessEntry[] {
  const entries: PsProcessEntry[] = [];
  const lines = output.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/u, '');
    if (line.trim().length === 0) {
      continue;
    }

    const match7 = PS_LINE_7_RE.exec(line);
    if (match7 !== null) {
      const cpuTimeMs = parsePsCpuTimeMs(match7[4]!);
      if (cpuTimeMs !== undefined) {
        const pid = Number.parseInt(match7[1]!, 10);
        const ppid = Number.parseInt(match7[2]!, 10);
        const cpuPercent = Number.parseFloat(match7[3]!.replace(',', '.'));
        const tty = match7[5]!.trim();
        const state = match7[6]!.trim();
        const command = match7[7]!.trim();
        if (
          Number.isFinite(pid) &&
          Number.isFinite(ppid) &&
          Number.isFinite(cpuPercent) &&
          command.length > 0
        ) {
          entries.push({ pid, ppid, cpuPercent, cpuTimeMs, tty, state, command });
        }
        continue;
      }
    }

    const match5 = PS_LINE_5_RE.exec(line);
    if (match5 === null) {
      continue;
    }
    const pid = Number.parseInt(match5[1]!, 10);
    const ppid = Number.parseInt(match5[2]!, 10);
    const cpuPercent = Number.parseFloat(match5[3]!.replace(',', '.'));
    const state = match5[4]!;
    const command = match5[5]!.trim();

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

const PS_BIN = existsSync('/bin/ps') ? '/bin/ps' : 'ps';
const LSOF_BIN = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';

function runPsSnapshot(): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    execFile(
      PS_BIN,
      ['-axo', 'pid=,ppid=,pcpu=,time=,tty=,state=,command='],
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
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
  if (/^python(\d)?(?:\.\d+)+$/u.test(base)) {
    return 'python3';
  }
  if (base === 'nodejs') {
    return 'node';
  }
  return base;
}

function isPythonBin(bin: string): boolean {
  return bin === 'python' || bin === 'python2' || bin === 'python3';
}

function binsMatch(execBin: string, targetBin: string): boolean {
  if (execBin === targetBin) {
    return true;
  }
  if ((execBin === 'mvn' || execBin === 'mvnw') && (targetBin === 'mvn' || targetBin === 'mvnw')) {
    return true;
  }
  if (
    (execBin === 'gradle' || execBin === 'gradlew') &&
    (targetBin === 'gradle' || targetBin === 'gradlew')
  ) {
    return true;
  }
  if (isPythonBin(execBin) && isPythonBin(targetBin)) {
    return true;
  }
  return (
    (execBin === 'node' || execBin === 'nodejs') &&
    (targetBin === 'node' || targetBin === 'nodejs')
  );
}

function detectJavaBuildOrTestBin(lowerCommand: string): string | undefined {
  if (
    lowerCommand.includes('plexus.classworlds') ||
    lowerCommand.includes('org.apache.maven') ||
    lowerCommand.includes('-dmaven.') ||
    lowerCommand.includes('/maven/')
  ) {
    return 'mvn';
  }
  if (
    lowerCommand.includes('org.gradle.') ||
    lowerCommand.includes('gradledaemon') ||
    lowerCommand.includes('gradle-wrapper')
  ) {
    return 'gradle';
  }
  if (
    lowerCommand.includes('surefirebooter') ||
    lowerCommand.includes('junit') ||
    lowerCommand.includes('testng')
  ) {
    return 'junit';
  }
  if (
    lowerCommand.includes('kotlin-compiler') ||
    lowerCommand.includes('kotlincompiledaemon')
  ) {
    return 'kotlinc';
  }
  if (lowerCommand.includes('sbt-launch') || lowerCommand.includes('xsbt.boot')) {
    return 'sbt';
  }
  return undefined;
}

function javaMatchesTargetBin(
  javaDerivedBin: string | undefined,
  lowerCommand: string,
  targetBin: string,
): boolean {
  if (targetBin === 'mvn' || targetBin === 'mvnw') {
    return (
      javaDerivedBin === 'mvn' ||
      javaDerivedBin === 'junit' ||
      lowerCommand.includes('maven') ||
      lowerCommand.includes('plexus.classworlds')
    );
  }
  if (targetBin === 'gradle' || targetBin === 'gradlew') {
    return (
      javaDerivedBin === 'gradle' ||
      javaDerivedBin === 'junit' ||
      lowerCommand.includes('gradle')
    );
  }
  if (targetBin === 'kotlinc' || targetBin === 'sbt') {
    return javaDerivedBin === targetBin;
  }
  return false;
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

type SubshellFrame =
  | { readonly kind: 'cmdsub'; readonly outerQuote: '"' | null; parenDepth: number }
  | { readonly kind: 'backtick'; readonly outerQuote: '"' | null };

function splitShellSegments(rawCommand: string): string[] {
  const input = rawCommand.slice(0, 4096);
  const segments: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  const frames: SubshellFrame[] = [];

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
    if (quote === "'") {
      if (ch === "'") quote = null;
      buf += ch;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      frames.push({ kind: 'cmdsub', outerQuote: quote, parenDepth: 1 });
      quote = null;
      buf += '$(';
      i += 1;
      continue;
    }
    if (ch === '`') {
      const top = frames[frames.length - 1];
      if (top !== undefined && top.kind === 'backtick' && quote === null) {
        frames.pop();
        quote = top.outerQuote;
      } else {
        frames.push({ kind: 'backtick', outerQuote: quote });
        quote = null;
      }
      buf += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === 'cmdsub') {
        if (ch === '(') {
          top.parenDepth += 1;
        } else if (ch === ')') {
          top.parenDepth -= 1;
          if (top.parenDepth === 0) {
            frames.pop();
            quote = top.outerQuote;
          }
        }
      }
      buf += ch;
      continue;
    }
    const next = input[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      push();
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') {
      push();
      if (ch === '\r' && next === '\n') {
        i += 1;
      }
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
  const frames: SubshellFrame[] = [];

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
      if (frames.length > 0) {
        current += ch;
      }
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        if (frames.length > 0) current += ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '$' && segment[i + 1] === '(') {
      frames.push({ kind: 'cmdsub', outerQuote: quote, parenDepth: 1 });
      quote = null;
      current += '$(';
      i += 1;
      continue;
    }
    if (ch === '`') {
      const top = frames[frames.length - 1];
      if (top !== undefined && top.kind === 'backtick' && quote === null) {
        frames.pop();
        quote = top.outerQuote;
      } else {
        frames.push({ kind: 'backtick', outerQuote: quote });
        quote = null;
      }
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        if (frames.length > 0) current += ch;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (frames.length > 0) {
        current += ch;
      } else {
        wasQuoted = true;
      }
      continue;
    }
    if (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.kind === 'cmdsub') {
        if (ch === '(') {
          top.parenDepth += 1;
        } else if (ch === ')') {
          top.parenDepth -= 1;
          if (top.parenDepth === 0) {
            frames.pop();
            quote = top.outerQuote;
          }
        }
      }
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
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

const GENERIC_PATH_SEGMENTS = new Set([
  'users',
  'home',
  'library',
  'applications',
  'system',
  'private',
  'volumes',
  'file:',
  'http:',
  'https:',
]);

function addPathFeatures(
  rawPath: string,
  targetPath: Set<string>,
  targetArg: Set<string>,
): void {
  const normalizedPath = rawPath.replace(/\/+$/u, '');
  if (normalizedPath.length < 4 || normalizedPath === '/dev/null') {
    return;
  }
  targetPath.add(normalizedPath);
  for (const seg of normalizedPath.split('/')) {
    if (seg.length >= 4 && !GENERIC_PATH_SEGMENTS.has(seg.toLowerCase())) {
      targetArg.add(seg);
    }
  }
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

  const segments = splitShellSegments(command);
  const fallbackBins: string[] = [];
  const fallbackQuotedTokens = new Set<string>();
  const fallbackPathTokens = new Set<string>();
  const fallbackArgTokens = new Set<string>();

  for (const segment of segments) {
    if (segment.startsWith('#')) {
      continue;
    }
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
      if (!tok.quoted && CONTROL_FLOW_PREFIX_TOKENS.has(tok.text.toLowerCase())) {
        idx += 1;
        continue;
      }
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
    let isSetupOrSinkSegment = false;
    if (head !== undefined) {
      const bin = normalizeBinName(head.text);
      if (!head.quoted && SHELL_SYNTAX_NOOP_BINS.has(bin)) {
        continue;
      }
      if (bin.length > 0) {
        if (SETUP_OR_SINK_BINS.has(bin)) {
          fallbackBins.push(bin);
          isSetupOrSinkSegment = true;
        } else {
          bins.add(bin);
          if (PACKAGE_EXEC_BINS.has(bin)) {
            const execTarget = cleaned.slice(idx + 1).find((t) => !t.text.startsWith('-'));
            if (execTarget !== undefined) {
              const targetBin = normalizeBinName(execTarget.text);
              if (targetBin.length > 0 && !execTarget.text.includes('/')) {
                bins.add(targetBin);
              }
            }
          }
        }
      }
    }

    const targetQuoted = isSetupOrSinkSegment ? fallbackQuotedTokens : quotedTokens;
    const targetPath = isSetupOrSinkSegment ? fallbackPathTokens : pathTokens;
    const targetArg = isSetupOrSinkSegment ? fallbackArgTokens : argTokens;

    for (let i = idx + 1; i < cleaned.length; i += 1) {
      const tok = cleaned[i]!;
      const text = tok.text.trim();
      if (text.length < 4) {
        continue;
      }
      if (tok.quoted) {
        targetQuoted.add(text);
      }
      if (text.startsWith('-')) {
        const eqIdx = text.indexOf('=');
        if (eqIdx > 0) {
          const val = text.slice(eqIdx + 1).trim();
          if (val.includes('/')) {
            addPathFeatures(val, targetPath, targetArg);
          } else if (val.length >= 3) {
            targetArg.add(text);
          }
        } else if (!tok.quoted && text.startsWith('--') && text.length >= 6) {
          targetArg.add(text);
        }
        continue;
      }
      if (text.includes('/')) {
        addPathFeatures(text, targetPath, targetArg);
      } else {
        targetArg.add(text);
      }
    }
  }

  const normalizedFullKey = commandKey.trim().toLowerCase();
  if (
    normalizedFullKey.length > 0 &&
    normalizedFullKey !== 'shell' &&
    !bins.has(normalizedFullKey) &&
    !fallbackBins.includes(normalizedFullKey)
  ) {
    const keyTokens = commandKey
      .trim()
      .split(/\s+/u)
      .filter((t) => t.length > 0);
    let keyBinIsSetupOrSink = false;
    const keyBin = keyTokens[0];
    if (keyBin !== undefined) {
      const normalizedKeyBin = normalizeBinName(keyBin);
      if (normalizedKeyBin.length > 0) {
        if (SETUP_OR_SINK_BINS.has(normalizedKeyBin)) {
          fallbackBins.push(normalizedKeyBin);
          keyBinIsSetupOrSink = true;
        } else {
          bins.add(normalizedKeyBin);
          if (PACKAGE_EXEC_BINS.has(normalizedKeyBin) && keyTokens[1] !== undefined) {
            const subBin = normalizeBinName(keyTokens[1]);
            if (subBin.length > 0 && !keyTokens[1].includes('/')) {
              bins.add(subBin);
            }
          }
        }
      }
    }
    const keyTargetArgs = keyBinIsSetupOrSink ? fallbackArgTokens : argTokens;
    for (const sub of keyTokens.slice(1)) {
      if (sub.length >= 4 && !sub.startsWith('-')) {
        keyTargetArgs.add(sub);
      }
    }
  }

  if (bins.size === 0) {
    for (const fb of fallbackBins) {
      bins.add(fb);
    }
    for (const fq of fallbackQuotedTokens) {
      quotedTokens.add(fq);
    }
    for (const fp of fallbackPathTokens) {
      pathTokens.add(fp);
    }
    for (const fa of fallbackArgTokens) {
      argTokens.add(fa);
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

  const firstToken = psTokens[0]!;
  const entryBin = normalizeBinName(firstToken);
  const macOsMarkerIdx = entry.command.toLowerCase().indexOf('.app/contents/macos/');
  const isMacOsAppProcess =
    firstToken.toLowerCase().includes('.app/contents/macos/') ||
    (macOsMarkerIdx > 0 &&
      entry.command.startsWith('/') &&
      !entry.command.slice(0, macOsMarkerIdx).includes(' /') &&
      !entry.command.slice(0, macOsMarkerIdx).includes(' -'));

  let macOsAppBinMatch = false;
  if (isMacOsAppProcess && entryBin !== 'python' && entryBin !== 'python3') {
    const afterMacOs =
      macOsMarkerIdx >= 0
        ? entry.command.slice(macOsMarkerIdx + '.app/contents/macos/'.length).toLowerCase()
        : '';
    const directlyMatchesSigBin = sig.bins.some(
      (b) =>
        binsMatch(entryBin, b) ||
        (afterMacOs.length > 0 && (afterMacOs === b || afterMacOs.startsWith(`${b} `))),
    );
    if (!directlyMatchesSigBin) {
      return undefined;
    }
    macOsAppBinMatch = true;
  }

  let score = 0;
  let directBinMatch = false;
  let matchedBin = false;
  let matchedHighToken = false;
  let matchedArgToken = false;
  const lowerCommand = entry.command.toLowerCase();
  const javaDerivedBin =
    entryBin === 'java' ? detectJavaBuildOrTestBin(lowerCommand) : undefined;

  if (sig.bins.some((b) => binsMatch(entryBin, b)) || macOsAppBinMatch) {
    score += 60;
    directBinMatch = true;
    matchedBin = true;
  } else if (
    entryBin === 'java' &&
    sig.bins.some((b) => javaMatchesTargetBin(javaDerivedBin, lowerCommand, b))
  ) {
    score += 55;
    directBinMatch = true;
    matchedBin = true;
  } else if (SHELL_OR_RUNNER_BINS.has(entryBin)) {
    const hasChildBinInArgs = psTokens.slice(1).some((tok) => {
      const argBin = normalizeBinName(tok);
      return sig.bins.some((b) => binsMatch(argBin, b));
    });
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
      matchedArgToken = true;
      if (argTok.length >= 6) {
        matchedHighToken = true;
      }
    }
  }

  const hasDistinguishingArgs =
    sig.quotedTokens.length > 0 || sig.pathTokens.length > 0 || sig.argTokens.length > 0;
  const matchedCwd = sig.cwd !== undefined && entry.command.includes(sig.cwd);
  if (
    (SHELL_OR_RUNNER_BINS.has(entryBin) || isMacOsAppProcess) &&
    hasDistinguishingArgs &&
    !matchedHighToken &&
    !matchedArgToken &&
    !matchedCwd
  ) {
    return undefined;
  }

  if (!matchedBin && !matchedHighToken) {
    return undefined;
  }

  if (sig.bins.length > 0 && !matchedBin) {
    return undefined;
  }

  if (matchedCwd) {
    score += 10;
  } else if (sig.cwdBase !== undefined && entry.command.includes(sig.cwdBase)) {
    score += 5;
  }

  return { entry, score, directBinMatch };
}

function compareScoredMatches(a: ScoredMatch, b: ScoredMatch): number {
  if (a.score !== b.score) {
    return b.score - a.score;
  }
  if (a.directBinMatch !== b.directBinMatch) {
    return a.directBinMatch ? -1 : 1;
  }
  if (a.entry.cpuPercent !== b.entry.cpuPercent) {
    return b.entry.cpuPercent - a.entry.cpuPercent;
  }
  return b.entry.pid - a.entry.pid;
}

function findRankedMatches(
  entries: readonly PsProcessEntry[],
  sig: CommandQuerySignature,
): ScoredMatch[] {
  const candidates: ScoredMatch[] = [];
  for (const entry of entries) {
    if (entry.pid === process.pid || isSelfPsProcess(entry)) {
      continue;
    }
    const candidate = scoreProcessEntry(entry, sig);
    if (candidate !== undefined) {
      candidates.push(candidate);
    }
  }
  candidates.sort(compareScoredMatches);
  return candidates;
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
  if (execBin === 'java') {
    return detectJavaBuildOrTestBin(command.toLowerCase());
  }
  if (DIRECT_SCRIPT_EXEC_RE.test(tokens[0]!)) {
    const scriptBin = execBin.replace(/\.(?:sh|m?js|cjs|py|m?ts)$/u, '');
    if (scriptBin.length > 0) {
      for (let j = 1; j < Math.min(tokens.length, 6); j += 1) {
        const arg = tokens[j]!;
        if (arg.startsWith('-')) {
          continue;
        }
        if (NODE_CLI_BUILD_SUBCOMMANDS.has(arg.toLowerCase())) {
          return scriptBin;
        }
      }
    }
  }
  if (
    execBin === 'node' ||
    execBin === 'python' ||
    execBin === 'python3' ||
    execBin === 'tsx' ||
    execBin === 'ts-node' ||
    execBin === 'sh' ||
    execBin === 'bash' ||
    execBin === 'zsh' ||
    execBin === 'dash'
  ) {
    const isNodeLikeRunner = execBin === 'node' || execBin === 'tsx' || execBin === 'ts-node';
    for (let i = 1; i < Math.min(tokens.length, 4); i += 1) {
      const tok = tokens[i]!;
      if (tok === '-c' || tok === '-lc' || tok === '-e' || tok === '--eval') {
        break;
      }
      if (tok.startsWith('-')) {
        continue;
      }
      const scriptBin = normalizeBinName(tok).replace(/\.(?:sh|m?js|cjs|py|m?ts)$/u, '');
      if (BUILD_OR_TEST_BINS.has(scriptBin)) {
        return scriptBin;
      }
      if (
        isNodeLikeRunner &&
        scriptBin.length > 0 &&
        /^[a-z0-9._-]+$/u.test(scriptBin) &&
        /[a-z]/u.test(scriptBin)
      ) {
        for (let j = i + 1; j < Math.min(tokens.length, Math.max(6, i + 5)); j += 1) {
          const arg = tokens[j]!;
          if (arg.startsWith('-')) {
            continue;
          }
          if (NODE_CLI_BUILD_SUBCOMMANDS.has(arg.toLowerCase())) {
            return scriptBin;
          }
        }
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
  let totalSubtreeCpu = 0;
  let activeWorkersCount = 0;

  for (const proc of subtree) {
    totalSubtreeCpu += proc.cpuPercent;
    if (proc.cpuPercent >= 15) {
      activeWorkersCount += 1;
    }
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

  const roundedTotalSubtreeCpu = Math.round(totalSubtreeCpu * 10) / 10;

  let totalBuildCpu = 0;
  for (const item of buildMatches) {
    totalBuildCpu += item.entry.cpuPercent;
  }

  const hasActiveBuild =
    buildMatches.some((item) => item.entry.cpuPercent > ACTIVE_BUILD_CPU_THRESHOLD) ||
    totalBuildCpu > ACTIVE_BUILD_CPU_THRESHOLD ||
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
      totalSubtreeCpuPercent: roundedTotalSubtreeCpu,
      activeWorkersCount,
      state: hottestBuild.entry.state,
      detail: `活跃编译/测试进程 (${uniqueBins}) · CPU ${hottestBuild.entry.cpuPercent.toFixed(1)}% · pid ${hottestBuild.entry.pid}`,
    };
  }

  // OS stopped or zombie root process takes precedence over stale CPU readings.
  if (/^[TZ]/u.test(matched.state)) {
    return {
      verdict: 'waiting_io_or_input',
      pid: matched.pid,
      cpuPercent: matched.cpuPercent,
      totalSubtreeCpuPercent: roundedTotalSubtreeCpu,
      activeWorkersCount,
      state: matched.state,
      detail: `CPU ${matched.cpuPercent.toFixed(1)}% · 状态 ${matched.state} · pid ${matched.pid}`,
    };
  }

  if (totalSubtreeCpu >= 125 || activeWorkersCount >= 2) {
    return {
      verdict: 'multi_core_active',
      pid: hottest.pid,
      cpuPercent: Math.max(hottest.cpuPercent, roundedTotalSubtreeCpu),
      totalSubtreeCpuPercent: roundedTotalSubtreeCpu,
      activeWorkersCount,
      state: hottest.state,
      detail: `多核并行计算中 · CPU ${totalSubtreeCpu.toFixed(1)}% · pid ${hottest.pid} (${formatProcessBin(hottest.command)})`,
    };
  }

  if (
    hottest.cpuPercent >= 85 &&
    hottest.cpuPercent <= 120 &&
    totalSubtreeCpu < 125 &&
    activeWorkersCount <= 1
  ) {
    const procBin = formatProcessBin(hottest.command);
    return {
      verdict: 'single_core_high_cpu',
      pid: hottest.pid,
      cpuPercent: hottest.cpuPercent,
      totalSubtreeCpuPercent: roundedTotalSubtreeCpu,
      activeWorkersCount,
      state: hottest.state,
      detail: `单核持续高占用 · CPU ${hottest.cpuPercent.toFixed(1)}% · pid ${hottest.pid} (${procBin})`,
    };
  }

  if (
    matched.cpuPercent <= IDLE_CPU_THRESHOLD &&
    maxSubtreeCpu <= IDLE_CPU_THRESHOLD &&
    totalSubtreeCpu <= IDLE_CPU_THRESHOLD &&
    WAITING_STATE_PREFIX_RE.test(matched.state)
  ) {
    return {
      verdict: 'waiting_io_or_input',
      pid: matched.pid,
      cpuPercent: matched.cpuPercent,
      totalSubtreeCpuPercent: roundedTotalSubtreeCpu,
      activeWorkersCount,
      state: matched.state,
      detail: `CPU ${matched.cpuPercent.toFixed(1)}% · 状态 ${matched.state} · pid ${matched.pid}`,
    };
  }

  return {
    verdict: 'running',
    pid: hottest.pid,
    cpuPercent: hottest.cpuPercent,
    totalSubtreeCpuPercent: roundedTotalSubtreeCpu,
    activeWorkersCount,
    state: hottest.state,
    detail: `运行中 · CPU ${hottest.cpuPercent.toFixed(1)}% · pid ${hottest.pid} (${formatProcessBin(hottest.command)})`,
  };
}

function isShellScriptExecution(command: string): boolean {
  return SHELL_SCRIPT_EXEC_RE.test(command.trim());
}

function normalizePosixDir(dir: string): string {
  const trimmed = dir.trim().replace(/\/+$/u, '');
  return trimmed.length === 0 ? '/' : trimmed;
}

function cwdMatchesWorkspace(processCwd: string, workspaceCwd: string): boolean {
  const procNorm = normalizePosixDir(processCwd);
  const wsNorm = normalizePosixDir(workspaceCwd);
  if (wsNorm.length < 6) {
    return false;
  }
  return procNorm === wsNorm || procNorm.startsWith(`${wsNorm}/`);
}

/**
 * Pure parser for `lsof -a -d cwd -Fn -p <pids>` output.
 */
export function parseLsofCwdOutput(output: string): ReadonlyMap<number, string> {
  const map = new Map<number, string>();
  let currentPid: number | undefined;
  for (const rawLine of output.split(/\r?\n/u)) {
    if (rawLine.length < 2) {
      continue;
    }
    const prefix = rawLine[0];
    const value = rawLine.slice(1).trim();
    if (prefix === 'p') {
      const parsed = Number.parseInt(value, 10);
      currentPid = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    } else if (prefix === 'n' && currentPid !== undefined && value.startsWith('/')) {
      map.set(currentPid, value);
    }
  }
  return map;
}

function collectWorkspaceFallbackCandidatePids(entries: readonly PsProcessEntry[]): number[] {
  const candidates: PsProcessEntry[] = [];
  for (const entry of entries) {
    if (entry.pid === process.pid || isSelfPsProcess(entry)) {
      continue;
    }
    if (detectBuildOrTestBin(entry.command) !== undefined || isShellScriptExecution(entry.command)) {
      candidates.push(entry);
    }
  }
  candidates.sort((a, b) => b.cpuPercent - a.cpuPercent || b.pid - a.pid);
  return candidates.slice(0, MAX_LSOF_CWD_CANDIDATE_PIDS).map((entry) => entry.pid);
}

function isProcessCwdCompatible(procCwd: string, targetCwd: string): boolean {
  const procNorm = normalizePosixDir(procCwd);
  const targetNorm = normalizePosixDir(targetCwd);
  if (targetNorm === '/') {
    return true;
  }
  return procNorm === targetNorm || procNorm.startsWith(`${targetNorm}/`);
}

function hasRealTty(tty: string | undefined): boolean {
  if (tty === undefined) {
    return false;
  }
  const trimmed = tty.trim();
  return trimmed.length > 0 && trimmed !== '??' && trimmed !== '?';
}

const SYN_OR_HALF_CLOSE_STATES = new Set([
  'SYN_SENT',
  'CLOSE_WAIT',
  'FIN_WAIT_1',
  'LAST_ACK',
]);

interface MutableFdRecord {
  readonly fd: string;
  type?: string;
  size?: number;
  name?: string;
  tcpState?: string;
}

interface MutablePidInspect {
  readonly cwds: string[];
  hasTtyOpen: boolean;
  hasStdinPipe: boolean;
  hasAnyIpSocket: boolean;
  readonly establishedSockets: Set<string>;
  readonly synOrHalfCloseSockets: Set<string>;
  stdoutBytesSum: number;
  hasStdoutBytes: boolean;
}

function createMutablePidInspect(): MutablePidInspect {
  return {
    cwds: [],
    hasTtyOpen: false,
    hasStdinPipe: false,
    hasAnyIpSocket: false,
    establishedSockets: new Set<string>(),
    synOrHalfCloseSockets: new Set<string>(),
    stdoutBytesSum: 0,
    hasStdoutBytes: false,
  };
}

function flushFdRecord(acc: MutablePidInspect, rec: MutableFdRecord | undefined): void {
  if (rec === undefined) {
    return;
  }
  const type = rec.type?.trim();
  const name = rec.name?.trim();
  if (rec.fd === 'cwd' && name !== undefined && name.startsWith('/')) {
    if (!acc.cwds.includes(name)) {
      acc.cwds.push(name);
    }
    return;
  }
  if (type === 'CHR' && name !== undefined && (name.includes('/dev/tty') || name.includes('/dev/ttys'))) {
    acc.hasTtyOpen = true;
  }
  if (rec.fd === '0' && (type === 'PIPE' || type === 'FIFO')) {
    acc.hasStdinPipe = true;
  }
  if ((rec.fd === '1' || rec.fd === '2') && type === 'REG' && rec.size !== undefined) {
    acc.stdoutBytesSum += rec.size;
    acc.hasStdoutBytes = true;
  }
  if (type === 'IPv4' || type === 'IPv6') {
    acc.hasAnyIpSocket = true;
    const tcpState = rec.tcpState;
    if (tcpState === 'ESTABLISHED') {
      const endpoint = name && name.length > 0 ? name : `${type}:established`;
      acc.establishedSockets.add(endpoint);
    } else if (tcpState !== undefined && SYN_OR_HALF_CLOSE_STATES.has(tcpState)) {
      const endpoint = name && name.length > 0 ? `${name}(${tcpState})` : tcpState;
      acc.synOrHalfCloseSockets.add(endpoint);
    }
  }
}

function finalizePidInspect(pid: number, acc: MutablePidInspect): LsofInspectSummary {
  const cwdByPid = new Map<number, string>();
  if (acc.cwds[0] !== undefined) {
    cwdByPid.set(pid, acc.cwds[0]);
  }
  return {
    cwds: [...acc.cwds],
    cwdByPid,
    hasTtyOpen: acc.hasTtyOpen,
    hasStdinPipe: acc.hasStdinPipe,
    hasAnyIpSocket: acc.hasAnyIpSocket,
    establishedSockets: [...acc.establishedSockets].sort(),
    synOrHalfCloseSockets: [...acc.synOrHalfCloseSockets].sort(),
    ...(acc.hasStdoutBytes ? { stdoutFileBytes: acc.stdoutBytesSum } : {}),
  };
}

/**
 * Pure parser for `lsof -nP -a -p <pids> -d ^txt -FftnTs`, keyed per PID.
 */
export function parseLsofInspectByPid(output: string): ReadonlyMap<number, LsofInspectSummary> {
  const accumulators = new Map<number, MutablePidInspect>();
  let currentPid: number | undefined;
  let currentAcc: MutablePidInspect | undefined;
  let currentFd: MutableFdRecord | undefined;

  for (const rawLine of output.split(/\r?\n/u)) {
    if (rawLine.length < 2) {
      continue;
    }
    const prefix = rawLine[0]!;
    const value = rawLine.slice(1).trim();
    if (prefix === 'p') {
      if (currentAcc !== undefined) {
        flushFdRecord(currentAcc, currentFd);
      }
      currentFd = undefined;
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        currentPid = parsed;
        currentAcc = accumulators.get(parsed);
        if (currentAcc === undefined) {
          currentAcc = createMutablePidInspect();
          accumulators.set(parsed, currentAcc);
        }
      } else {
        currentPid = undefined;
        currentAcc = undefined;
      }
      continue;
    }
    if (currentPid === undefined || currentAcc === undefined) {
      continue;
    }
    if (prefix === 'f') {
      flushFdRecord(currentAcc, currentFd);
      currentFd = { fd: value };
      continue;
    }
    if (currentFd === undefined) {
      continue;
    }
    if (prefix === 't') {
      currentFd.type = value;
    } else if (prefix === 's') {
      const parsedSize = Number.parseInt(value, 10);
      if (Number.isFinite(parsedSize) && parsedSize >= 0) {
        currentFd.size = parsedSize;
      }
    } else if (prefix === 'n') {
      currentFd.name = value;
    } else if (prefix === 'T' && value.startsWith('ST=')) {
      currentFd.tcpState = value.slice(3).trim();
    }
  }

  if (currentAcc !== undefined) {
    flushFdRecord(currentAcc, currentFd);
  }

  const out = new Map<number, LsofInspectSummary>();
  for (const [pid, acc] of accumulators) {
    out.set(pid, finalizePidInspect(pid, acc));
  }
  return out;
}

export function mergeLsofInspectSummaries(
  summaries: readonly LsofInspectSummary[],
): LsofInspectSummary {
  const cwds: string[] = [];
  const cwdByPid = new Map<number, string>();
  const established = new Set<string>();
  const synOrHalfClose = new Set<string>();
  let hasTtyOpen = false;
  let hasStdinPipe = false;
  let hasAnyIpSocket = false;
  let stdoutSum = 0;
  let hasStdout = false;

  for (const summary of summaries) {
    for (const dir of summary.cwds) {
      if (!cwds.includes(dir)) {
        cwds.push(dir);
      }
    }
    for (const [pid, dir] of summary.cwdByPid) {
      cwdByPid.set(pid, dir);
    }
    if (summary.hasTtyOpen) hasTtyOpen = true;
    if (summary.hasStdinPipe) hasStdinPipe = true;
    if (summary.hasAnyIpSocket) hasAnyIpSocket = true;
    for (const sock of summary.establishedSockets) {
      established.add(sock);
    }
    for (const sock of summary.synOrHalfCloseSockets) {
      synOrHalfClose.add(sock);
    }
    if (summary.stdoutFileBytes !== undefined) {
      stdoutSum += summary.stdoutFileBytes;
      hasStdout = true;
    }
  }

  return {
    cwds,
    cwdByPid,
    hasTtyOpen,
    hasStdinPipe,
    hasAnyIpSocket,
    establishedSockets: [...established].sort(),
    synOrHalfCloseSockets: [...synOrHalfClose].sort(),
    ...(hasStdout ? { stdoutFileBytes: stdoutSum } : {}),
  };
}

/**
 * Pure parser for `lsof -nP -a -p <pids> -d ^txt -FftnTs` output.
 */
export function parseLsofInspectOutput(output: string): LsofInspectSummary {
  return mergeLsofInspectSummaries([...parseLsofInspectByPid(output).values()]);
}

/**
 * Pure 4-way blocking root-cause classifier for quiescent processes.
 */
export function classifyBlockingKind(params: {
  readonly matchedState: string;
  readonly matchedTty?: string;
  readonly lsof?: LsofInspectSummary;
}): ProcessBlockingKind {
  const { matchedState, matchedTty, lsof } = params;
  if (/^[TZ]/u.test(matchedState)) {
    return 'stopped_or_zombie';
  }
  if (matchedState.includes('T')) {
    return 'stdin_or_tty';
  }
  if (lsof !== undefined) {
    if (lsof.synOrHalfCloseSockets.length > 0 && lsof.establishedSockets.length === 0) {
      return 'network_syn_or_halfclose';
    }
    if (lsof.establishedSockets.length > 0) {
      return 'network_established';
    }
    if (lsof.hasTtyOpen && lsof.establishedSockets.length === 0) {
      return 'stdin_or_tty';
    }
    if (
      !lsof.hasAnyIpSocket &&
      lsof.hasStdinPipe &&
      /^[SIU]/u.test(matchedState) &&
      hasRealTty(matchedTty)
    ) {
      return 'stdin_or_tty';
    }
  }
  return 'disk_or_sleep';
}

function runLsofInspect(pids: readonly number[]): Promise<string | undefined> {
  const uniquePids = [...new Set(pids.filter((pid) => Number.isFinite(pid) && pid > 0))].slice(
    0,
    MAX_LSOF_INSPECT_PIDS,
  );
  if (uniquePids.length === 0) {
    return Promise.resolve(undefined);
  }
  return new Promise<string | undefined>((resolve) => {
    execFile(
      LSOF_BIN,
      ['-nP', '-a', '-p', uniquePids.join(','), '-d', '^txt', '-FftnTs'],
      {
        timeout: LSOF_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null && (!stdout || stdout.trim().length === 0)) {
          resolve(undefined);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout));
      },
    );
  });
}

function isBuildScriptToken(token: string): boolean {
  return BUILD_SCRIPT_NAME_RE.test(token.trim());
}

function isBuildSegmentTokens(tokens: readonly string[], depth = 0): boolean {
  let idx = 0;
  while (idx < tokens.length) {
    const raw = tokens[idx]!;
    if (CONTROL_FLOW_PREFIX_TOKENS.has(raw.toLowerCase())) {
      idx += 1;
      continue;
    }
    if (isEnvAssignment(raw)) {
      idx += 1;
      continue;
    }
    const lower = normalizeBinName(raw);
    if (lower === 'sudo') {
      return false;
    }
    if (WRAPPER_BINS.has(lower)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        idx += 1;
      }
      if ((lower === 'timeout' || lower === 'gtimeout') && idx < tokens.length) {
        if (/^\d+(?:\.\d+)?[smhd]?$/iu.test(tokens[idx]!)) {
          idx += 1;
        }
      }
      continue;
    }
    break;
  }

  const headRaw = tokens[idx];
  if (headRaw === undefined) {
    return false;
  }
  const head = normalizeBinName(headRaw);
  const rest = tokens.slice(idx + 1);
  if (DISALLOWED_FALLBACK_BINS.has(head)) {
    return false;
  }

  if (head === 'swift') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return sub === 'build' || sub === 'test' || sub === 'package';
  }
  if (head === 'cargo') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return (
      sub === 'build' ||
      sub === 'test' ||
      sub === 'check' ||
      sub === 'clippy' ||
      sub === 'fmt' ||
      sub === 'doc' ||
      sub === 'bench'
    );
  }
  if (head === 'go') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return sub === 'test' || sub === 'build' || sub === 'vet' || sub === 'generate' || sub === 'fmt';
  }
  if (DIRECT_BUILD_TEST_LINT_DEV_BINS.has(head)) {
    return true;
  }
  if (head === 'mcak') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return sub === 'dev' || sub === 'build' || sub === 'test' || sub === 'release';
  }
  if (head === 'next' || head === 'nuxt' || head === 'astro' || head === 'remix' || head === 'svelte-kit') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return (
      sub === undefined ||
      sub === 'build' ||
      sub === 'dev' ||
      sub === 'lint' ||
      sub === 'typecheck' ||
      sub === 'check' ||
      sub === 'start' ||
      sub === 'preview'
    );
  }
  if (head === 'dotnet') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return sub === 'build' || sub === 'test' || sub === 'publish' || sub === 'pack' || sub === 'format';
  }
  if (head === 'mix') {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    return sub === 'compile' || sub === 'test' || sub === 'format' || sub === 'credo' || sub === 'dialyzer';
  }
  if (isPythonBin(head)) {
    const mIdx = rest.indexOf('-m');
    if (mIdx >= 0 && mIdx + 1 < rest.length) {
      const mod = normalizeBinName(rest[mIdx + 1]!);
      return (
        mod === 'pytest' ||
        mod === 'unittest' ||
        mod === 'mypy' ||
        mod === 'ruff' ||
        mod === 'flake8' ||
        mod === 'pylint' ||
        mod === 'black' ||
        mod === 'compileall' ||
        mod === 'py_compile'
      );
    }
    return false;
  }
  if (PACKAGE_EXEC_BINS.has(head)) {
    const execArgs = rest.filter((tok) => !tok.startsWith('-'));
    return execArgs.length > 0 && isBuildSegmentTokens(execArgs, depth + 1);
  }
  if (PACKAGE_MANAGER_BINS.has(head)) {
    const nonFlagIdx = rest.findIndex((tok) => !tok.startsWith('-'));
    if (nonFlagIdx < 0) {
      return false;
    }
    const sub = rest[nonFlagIdx]!.toLowerCase();
    if (sub === 'exec' || sub === 'dlx') {
      return isBuildSegmentTokens(rest.slice(nonFlagIdx + 1), depth + 1);
    }
    if (sub === 'run' || sub === 'run-script') {
      const script = rest.slice(nonFlagIdx + 1).find((tok) => !tok.startsWith('-'));
      return script !== undefined && isBuildScriptToken(script);
    }
    return isBuildScriptToken(sub);
  }
  if (head === 'node' || head === 'tsx' || head === 'ts-node') {
    const script = rest.find((tok) => !tok.startsWith('-'));
    if (script === undefined) {
      return false;
    }
    const base = normalizeBinName(script).replace(/\.(?:m?js|cjs|ts|mts)$/u, '');
    return DIRECT_BUILD_TEST_LINT_DEV_BINS.has(base);
  }
  if (head === 'sh' || head === 'bash' || head === 'zsh' || head === 'dash') {
    if (depth === 0) {
      const cIdx = rest.findIndex((tok) => tok === '-c' || tok === '-lc');
      if (cIdx >= 0 && cIdx + 1 < rest.length) {
        return isWorkspaceBuildFallbackAllowed(rest[cIdx + 1]!, '', depth + 1);
      }
    }
    const script = rest.find((tok) => !tok.startsWith('-'));
    return script !== undefined && BUILD_SHELL_SCRIPT_RE.test(script);
  }
  if (!SETUP_OR_SINK_BINS.has(head) && !SHELL_SYNTAX_NOOP_BINS.has(head)) {
    const sub = rest.find((tok) => !tok.startsWith('-'))?.toLowerCase();
    if (sub === 'build' || sub === 'compile' || sub === 'bundle' || sub === 'release') {
      return true;
    }
  }
  return false;
}

function segmentContainsDisallowedBin(tokens: readonly string[]): boolean {
  for (const raw of tokens) {
    if (isEnvAssignment(raw)) continue;
    const bin = normalizeBinName(raw);
    if (DISALLOWED_FALLBACK_BINS.has(bin)) {
      return true;
    }
    if (!WRAPPER_BINS.has(bin) && !SETUP_OR_SINK_BINS.has(bin)) {
      return false;
    }
  }
  return false;
}

/**
 * Only permit workspace-wide active build fallback when the pending command itself
 * is a build/test/lint/typecheck/dev-server command (and contains no file-mutation,
 * git, network, or privileged segments).
 */
export function isWorkspaceBuildFallbackAllowed(
  command: string,
  commandKey = '',
  depth = 0,
): boolean {
  if (depth > 1) {
    return false;
  }
  const source = command.trim().length > 0 ? command : commandKey;
  const segments = splitShellSegments(source);
  if (segments.length === 0) {
    return false;
  }

  let hasBuildSegment = false;
  for (const segment of segments) {
    if (segment.startsWith('#')) {
      continue;
    }
    const rawTokens = tokenizePreservingQuotes(segment);
    const tokens: string[] = [];
    for (let i = 0; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i]!;
      if (!tok.quoted && isRedirectionOperator(tok.text)) {
        i += 1;
        continue;
      }
      if (!tok.quoted && isAttachedRedirection(tok.text)) {
        continue;
      }
      tokens.push(tok.text);
    }
    if (tokens.length === 0) {
      continue;
    }
    if (segmentContainsDisallowedBin(tokens)) {
      return false;
    }
    if (isBuildSegmentTokens(tokens, depth)) {
      hasBuildSegment = true;
      continue;
    }
    const firstNonEnv = tokens.find(
      (t) => !CONTROL_FLOW_PREFIX_TOKENS.has(t.toLowerCase()) && !isEnvAssignment(t),
    );
    if (firstNonEnv !== undefined) {
      const normalized = normalizeBinName(firstNonEnv);
      if (SETUP_OR_SINK_BINS.has(normalized) || SHELL_SYNTAX_NOOP_BINS.has(normalized)) {
        continue;
      }
    }
    return false;
  }

  return hasBuildSegment;
}

const TEST_FILE_SPEC_RE = /\b[^\s'"]+\.(?:test|spec)\.[a-z0-9]+\b/giu;

function extractConcreteTestFileTokens(text: string): string[] {
  const matches = text.match(TEST_FILE_SPEC_RE) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const base = raw.split('/').pop()?.toLowerCase() ?? raw.toLowerCase();
    if (base.length >= 6 && !seen.has(base)) {
      seen.add(base);
      out.push(base);
    }
  }
  return out;
}

function findWorkspaceActiveBuildFallback(
  entries: readonly PsProcessEntry[],
  cwd: string | undefined,
  cwdByPid?: ReadonlyMap<number, string>,
  queryCommand = '',
): PsProcessEntry | undefined {
  if (cwd === undefined || cwd.length < 6) {
    return undefined;
  }
  const queryTestFiles = extractConcreteTestFileTokens(queryCommand);
  let best: PsProcessEntry | undefined;
  for (const entry of entries) {
    if (entry.pid === process.pid || isSelfPsProcess(entry)) {
      continue;
    }
    const isBuildBin = detectBuildOrTestBin(entry.command) !== undefined;
    const isScript = !isBuildBin && isShellScriptExecution(entry.command);
    if (!isBuildBin && !isScript) {
      continue;
    }
    if (queryTestFiles.length > 0) {
      const candidateTestFiles = extractConcreteTestFileTokens(entry.command);
      if (
        candidateTestFiles.length > 0 &&
        !queryTestFiles.some((file) => candidateTestFiles.includes(file))
      ) {
        continue;
      }
    }
    const matchedByArgv = isBuildBin && entry.command.includes(cwd);
    const procCwd = cwdByPid?.get(entry.pid);
    const matchedByOsCwd = procCwd !== undefined && cwdMatchesWorkspace(procCwd, cwd);
    if (!matchedByArgv && !matchedByOsCwd) {
      continue;
    }
    if (
      best === undefined ||
      entry.cpuPercent > best.cpuPercent ||
      (entry.cpuPercent === best.cpuPercent && entry.pid > best.pid)
    ) {
      best = entry;
    }
  }
  return best;
}

function resolveProcessCwds(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
  if (pids.length === 0) {
    return Promise.resolve(new Map());
  }
  return new Promise((resolve) => {
    execFile(
      LSOF_BIN,
      ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')],
      {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER_BYTES,
      },
      (error, stdout) => {
        if (error !== null && (!stdout || stdout.trim().length === 0)) {
          resolve(new Map());
          return;
        }
        resolve(parseLsofCwdOutput(stdout));
      },
    );
  });
}

function subtreeMentionsCwd(subtree: readonly PsProcessEntry[], cwd: string): boolean {
  return subtree.some((entry) => entry.command.includes(cwd));
}

function computeSubtreeCpuTimeMs(subtree: readonly PsProcessEntry[]): number | undefined {
  let sum = 0;
  let hasAny = false;
  for (const proc of subtree) {
    if (proc.cpuTimeMs !== undefined && Number.isFinite(proc.cpuTimeMs)) {
      sum += proc.cpuTimeMs;
      hasAny = true;
    }
  }
  return hasAny ? sum : undefined;
}

function buildSubtreeFingerprint(subtree: readonly PsProcessEntry[]): string {
  return [...subtree]
    .sort((a, b) => a.pid - b.pid)
    .map((proc) => `${proc.pid}:${formatProcessBin(proc.command)}`)
    .join(',');
}

interface ResolvedMatch {
  readonly matched: PsProcessEntry;
  readonly subtree: readonly PsProcessEntry[];
  readonly matchedViaHostPid: boolean;
  readonly cwdVerified: boolean | undefined;
}

function getKnownCwdForPid(
  pid: number,
  cwdByPid?: ReadonlyMap<number, string>,
  lsofByPid?: ReadonlyMap<number, LsofInspectSummary>,
  lsofInspect?: LsofInspectSummary,
): string | undefined {
  return (
    lsofByPid?.get(pid)?.cwds[0] ??
    lsofInspect?.cwdByPid.get(pid) ??
    cwdByPid?.get(pid)
  );
}

function resolveCandidateSelection(
  entries: readonly PsProcessEntry[],
  signature: CommandQuerySignature,
  options: {
    readonly command: string;
    readonly commandKey: string;
    readonly hostPid?: number;
    readonly cwdByPid?: ReadonlyMap<number, string>;
    readonly lsofByPid?: ReadonlyMap<number, LsofInspectSummary>;
    readonly lsofInspect?: LsofInspectSummary;
  },
): ResolvedMatch | undefined {
  const { command, commandKey, hostPid, cwdByPid, lsofByPid, lsofInspect } = options;

  if (hostPid !== undefined && Number.isFinite(hostPid) && hostPid > 0) {
    const hostEntry = entries.find((entry) => entry.pid === hostPid);
    if (hostEntry !== undefined) {
      const descendants = collectSubtree(hostEntry, entries).filter(
        (entry) => entry.pid !== hostEntry.pid,
      );
      if (descendants.length > 0) {
        const hostRanked = findRankedMatches(descendants, signature);
        const hostMatch =
          hostRanked[0]?.entry ??
          (isWorkspaceBuildFallbackAllowed(command, commandKey)
            ? findWorkspaceActiveBuildFallback(descendants, signature.cwd, cwdByPid, command)
            : undefined);
        if (hostMatch !== undefined) {
          return {
            matched: hostMatch,
            subtree: collectSubtree(hostMatch, entries),
            matchedViaHostPid: true,
            cwdVerified: true,
          };
        }
      }
    }
  }

  const ranked = findRankedMatches(entries, signature);
  for (const scored of ranked) {
    const candidate = scored.entry;
    const subtree = collectSubtree(candidate, entries);
    if (signature.cwd !== undefined) {
      const procCwd = getKnownCwdForPid(candidate.pid, cwdByPid, lsofByPid, lsofInspect);
      if (procCwd !== undefined) {
        if (!isProcessCwdCompatible(procCwd, signature.cwd)) {
          continue;
        }
        return {
          matched: candidate,
          subtree,
          matchedViaHostPid: false,
          cwdVerified: true,
        };
      }
      if (subtreeMentionsCwd(subtree, signature.cwd)) {
        return {
          matched: candidate,
          subtree,
          matchedViaHostPid: false,
          cwdVerified: true,
        };
      }
      return {
        matched: candidate,
        subtree,
        matchedViaHostPid: false,
        cwdVerified: false,
      };
    }

    return {
      matched: candidate,
      subtree,
      matchedViaHostPid: false,
      cwdVerified: undefined,
    };
  }

  if (isWorkspaceBuildFallbackAllowed(command, commandKey)) {
    const fallback = findWorkspaceActiveBuildFallback(
      entries,
      signature.cwd,
      cwdByPid,
      command,
    );
    if (fallback !== undefined) {
      return {
        matched: fallback,
        subtree: collectSubtree(fallback, entries),
        matchedViaHostPid: false,
        cwdVerified: signature.cwd !== undefined ? true : undefined,
      };
    }
  }

  return undefined;
}

function mergeCwdMaps(
  cwdByPid?: ReadonlyMap<number, string>,
  lsofByPid?: ReadonlyMap<number, LsofInspectSummary>,
  lsofInspect?: LsofInspectSummary,
): ReadonlyMap<number, string> | undefined {
  if (cwdByPid === undefined && lsofByPid === undefined && lsofInspect === undefined) {
    return undefined;
  }
  const merged = new Map<number, string>();
  if (cwdByPid !== undefined) {
    for (const [pid, dir] of cwdByPid) {
      merged.set(pid, dir);
    }
  }
  if (lsofInspect !== undefined) {
    for (const [pid, dir] of lsofInspect.cwdByPid) {
      merged.set(pid, dir);
    }
  }
  if (lsofByPid !== undefined) {
    for (const [pid, summary] of lsofByPid) {
      if (summary.cwds[0] !== undefined) {
        merged.set(pid, summary.cwds[0]);
      }
    }
  }
  return merged;
}

export function probeEntriesForCommand(
  entries: readonly PsProcessEntry[],
  input: {
    readonly command: string;
    readonly commandKey: string;
    readonly cwd?: string;
    readonly hostPid?: number;
    readonly previousSample?: ProcessProbeSample;
    readonly nowMs?: number;
    readonly cwdByPid?: ReadonlyMap<number, string>;
    readonly lsofInspect?: LsofInspectSummary;
    readonly lsofByPid?: ReadonlyMap<number, LsofInspectSummary>;
  },
): ProcessProbeResult {
  const command = typeof input.command === 'string' ? input.command : '';
  const commandKey = typeof input.commandKey === 'string' ? input.commandKey : '';
  if (command.trim().length === 0 && commandKey.trim().length === 0) {
    return { verdict: 'not_found' };
  }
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

  const effectiveCwdByPid = mergeCwdMaps(input.cwdByPid, input.lsofByPid, input.lsofInspect);
  const resolved = resolveCandidateSelection(entries, signature, {
    command,
    commandKey,
    ...(input.hostPid === undefined ? {} : { hostPid: input.hostPid }),
    ...(effectiveCwdByPid === undefined ? {} : { cwdByPid: effectiveCwdByPid }),
    ...(input.lsofByPid === undefined ? {} : { lsofByPid: input.lsofByPid }),
    ...(input.lsofInspect === undefined ? {} : { lsofInspect: input.lsofInspect }),
  });
  if (resolved === undefined) {
    return { verdict: 'not_found' };
  }

  const { matched, subtree, cwdVerified } = resolved;
  const base = evaluateSubtree(matched, subtree);

  let subtreeLsof: LsofInspectSummary | undefined = input.lsofInspect;
  if (input.lsofByPid !== undefined) {
    const summaries: LsofInspectSummary[] = [];
    for (const proc of subtree) {
      const item = input.lsofByPid.get(proc.pid);
      if (item !== undefined) {
        summaries.push(item);
      }
    }
    if (summaries.length > 0) {
      subtreeLsof = mergeLsofInspectSummaries(summaries);
    }
  }

  const cpuTimeMs = computeSubtreeCpuTimeMs(subtree);
  const subtreeFingerprint = buildSubtreeFingerprint(subtree);
  const prev = input.previousSample;

  let cpuTimeDeltaMs: number | undefined;
  if (
    prev !== undefined &&
    prev.pid === matched.pid &&
    prev.cpuTimeMs !== undefined &&
    cpuTimeMs !== undefined
  ) {
    cpuTimeDeltaMs = Math.max(0, cpuTimeMs - prev.cpuTimeMs);
  }

  let pidChurn: boolean | undefined;
  if (prev !== undefined) {
    const fingerprintChanged =
      prev.subtreeFingerprint !== undefined && subtreeFingerprint !== prev.subtreeFingerprint;
    const pidChangedSameSession =
      prev.pid !== undefined && prev.pid !== matched.pid && cwdVerified === true;
    if (fingerprintChanged || pidChangedSameSession) {
      pidChurn = true;
    } else if (
      prev.subtreeFingerprint !== undefined ||
      (prev.pid !== undefined && cwdVerified === true)
    ) {
      pidChurn = false;
    }
  }

  const socketSignature =
    subtreeLsof !== undefined ? subtreeLsof.establishedSockets.join(',') : undefined;
  let socketChurn: boolean | undefined;
  if (prev?.socketSignature !== undefined && socketSignature !== undefined) {
    socketChurn = prev.socketSignature !== socketSignature;
  }

  const stdoutFileBytes = subtreeLsof?.stdoutFileBytes;
  let stdoutBytesDelta: number | undefined;
  if (prev?.stdoutFileBytes !== undefined && stdoutFileBytes !== undefined) {
    stdoutBytesDelta = Math.max(0, stdoutFileBytes - prev.stdoutFileBytes);
  }

  const blockingKind: ProcessBlockingKind | undefined =
    base.verdict === 'waiting_io_or_input'
      ? classifyBlockingKind({
          matchedState: matched.state,
          ...(matched.tty === undefined ? {} : { matchedTty: matched.tty }),
          ...(subtreeLsof === undefined ? {} : { lsof: subtreeLsof }),
        })
      : undefined;

  const incrementalFields = {
    ...(cpuTimeMs === undefined ? {} : { cpuTimeMs }),
    ...(cpuTimeDeltaMs === undefined ? {} : { cpuTimeDeltaMs }),
    subtreeFingerprint,
    ...(pidChurn === undefined ? {} : { pidChurn }),
    ...(socketSignature === undefined ? {} : { socketSignature }),
    ...(socketChurn === undefined ? {} : { socketChurn }),
    ...(stdoutFileBytes === undefined ? {} : { stdoutFileBytes }),
    ...(stdoutBytesDelta === undefined ? {} : { stdoutBytesDelta }),
    ...(blockingKind === undefined ? {} : { blockingKind }),
    ...(cwdVerified === undefined ? {} : { cwdVerified }),
  };

  if (base.verdict === 'single_core_high_cpu' && prev !== undefined) {
    const progressReasons: string[] = [];
    if (pidChurn === true) {
      progressReasons.push('子进程推进');
    }
    if (socketChurn === true) {
      progressReasons.push('网络连接切换');
    }
    if (stdoutBytesDelta !== undefined && stdoutBytesDelta > 0) {
      progressReasons.push(`输出增长 +${stdoutBytesDelta}B`);
    }
    if (progressReasons.length > 0) {
      return {
        verdict: 'running',
        pid: base.pid ?? matched.pid,
        cpuPercent: base.cpuPercent ?? matched.cpuPercent,
        ...(base.totalSubtreeCpuPercent === undefined
          ? {}
          : { totalSubtreeCpuPercent: base.totalSubtreeCpuPercent }),
        ...(base.activeWorkersCount === undefined
          ? {}
          : { activeWorkersCount: base.activeWorkersCount }),
        state: base.state ?? matched.state,
        detail: `运行中 (${progressReasons.join(' · ')}) · CPU ${(base.cpuPercent ?? matched.cpuPercent).toFixed(1)}% · pid ${base.pid ?? matched.pid} (${formatProcessBin(matched.command)})`,
        ...incrementalFields,
      };
    }
  }

  if (base.verdict === 'waiting_io_or_input' && prev !== undefined) {
    const sampleElapsedMs =
      input.nowMs !== undefined && prev !== undefined && Number.isFinite(prev.sampledAt)
        ? Math.max(0, input.nowMs - prev.sampledAt)
        : undefined;
    const minCpuProgressMs =
      sampleElapsedMs !== undefined && sampleElapsedMs >= LONG_INTERVAL_DUTY_GATE_MS
        ? Math.max(
            MIN_CPU_TIME_PROGRESS_MS,
            Math.round(sampleElapsedMs * MIN_LONG_INTERVAL_CPU_DUTY_CYCLE),
          )
        : MIN_CPU_TIME_PROGRESS_MS;
    const progressReasons: string[] = [];
    if (cpuTimeDeltaMs !== undefined && cpuTimeDeltaMs >= minCpuProgressMs) {
      progressReasons.push(`累计 CPU +${cpuTimeDeltaMs}ms`);
    }
    if (pidChurn === true) {
      progressReasons.push('子进程推进');
    }
    if (socketChurn === true) {
      progressReasons.push('网络连接切换');
    }
    if (stdoutBytesDelta !== undefined && stdoutBytesDelta > 0) {
      progressReasons.push(`输出增长 +${stdoutBytesDelta}B`);
    }
    if (progressReasons.length > 0) {
      return {
        verdict: 'running',
        pid: matched.pid,
        cpuPercent: matched.cpuPercent,
        ...(base.totalSubtreeCpuPercent === undefined
          ? {}
          : { totalSubtreeCpuPercent: base.totalSubtreeCpuPercent }),
        ...(base.activeWorkersCount === undefined
          ? {}
          : { activeWorkersCount: base.activeWorkersCount }),
        state: matched.state,
        detail: `运行中 (${progressReasons.join(' · ')}) · CPU ${matched.cpuPercent.toFixed(1)}% · pid ${matched.pid} (${formatProcessBin(matched.command)})`,
        ...incrementalFields,
      };
    }
  }

  return {
    ...base,
    ...incrementalFields,
  };
}

const DEFAULT_PS_CACHE_TTL_MS = 250;

export interface MacOsProcessProbeDeps {
  readonly runPs?: () => Promise<string | undefined>;
  readonly runLsofInspect?: (pids: readonly number[]) => Promise<string | undefined>;
  readonly resolveProcessCwds?: (pids: readonly number[]) => Promise<ReadonlyMap<number, string>>;
  readonly psCacheTtlMs?: number;
}

function collectInspectPids(
  entries: readonly PsProcessEntry[],
  signature: CommandQuerySignature,
  topSubtree: readonly PsProcessEntry[],
  includeOtherRanked: boolean,
): number[] {
  const pids: number[] = [];
  const seen = new Set<number>();
  const addPid = (pid: number): void => {
    if (!seen.has(pid) && pid > 0 && pids.length < MAX_LSOF_INSPECT_PIDS) {
      seen.add(pid);
      pids.push(pid);
    }
  };

  if (topSubtree[0] !== undefined) {
    addPid(topSubtree[0].pid);
  }
  if (includeOtherRanked) {
    const ranked = findRankedMatches(entries, signature);
    for (const item of ranked.slice(0, 4)) {
      addPid(item.entry.pid);
    }
  }
  for (const proc of topSubtree) {
    addPid(proc.pid);
  }
  return pids;
}

/**
 * On-demand macOS OS process probe adapter using
 * `ps -axo pid=,ppid=,pcpu=,time=,tty=,state=,command=` and bounded `lsof -nP -d ^txt -FftnTs`.
 *
 * Strictly read-only, non-polling, and fail-safe (never throws).
 */
export class MacOsProcessProbeAdapter implements ProcessProbePort {
  private readonly runPsFn: () => Promise<string | undefined>;
  private readonly runLsofInspectFn: (pids: readonly number[]) => Promise<string | undefined>;
  private readonly resolveCwdsFn: (pids: readonly number[]) => Promise<ReadonlyMap<number, string>>;
  private readonly psCacheTtlMs: number;
  private cachedPsEntries: readonly PsProcessEntry[] | undefined;
  private cachedPsAtMs: number | undefined;
  private inFlightPsPromise: Promise<readonly PsProcessEntry[] | undefined> | undefined;
  private inFlightPsAtMs: number | undefined;
  private inFlightPsToken = 0;

  constructor(deps: MacOsProcessProbeDeps = {}) {
    this.runPsFn = deps.runPs ?? runPsSnapshot;
    this.runLsofInspectFn = deps.runLsofInspect ?? runLsofInspect;
    this.resolveCwdsFn = deps.resolveProcessCwds ?? resolveProcessCwds;
    if (
      deps.psCacheTtlMs !== undefined &&
      Number.isFinite(deps.psCacheTtlMs) &&
      deps.psCacheTtlMs >= 0
    ) {
      this.psCacheTtlMs = Math.floor(deps.psCacheTtlMs);
    } else {
      this.psCacheTtlMs = deps.runPs === undefined ? DEFAULT_PS_CACHE_TTL_MS : 0;
    }
  }

  private async loadPsEntries(nowMs: number): Promise<readonly PsProcessEntry[] | undefined> {
    if (
      this.psCacheTtlMs > 0 &&
      this.cachedPsEntries !== undefined &&
      this.cachedPsAtMs !== undefined &&
      nowMs >= this.cachedPsAtMs &&
      nowMs - this.cachedPsAtMs < this.psCacheTtlMs
    ) {
      return this.cachedPsEntries;
    }

    if (
      this.inFlightPsPromise !== undefined &&
      (this.inFlightPsAtMs === undefined || nowMs >= this.inFlightPsAtMs)
    ) {
      return this.inFlightPsPromise;
    }

    const token = ++this.inFlightPsToken;
    const fetchPromise = (async (): Promise<readonly PsProcessEntry[] | undefined> => {
      try {
        const rawPs = await this.runPsFn();
        if (rawPs === undefined || rawPs.trim().length === 0) {
          this.cachedPsEntries = undefined;
          this.cachedPsAtMs = undefined;
          return undefined;
        }
        const entries = parsePsOutput(rawPs);
        if (entries.length === 0) {
          this.cachedPsEntries = undefined;
          this.cachedPsAtMs = undefined;
          return undefined;
        }
        if (this.psCacheTtlMs > 0) {
          this.cachedPsEntries = entries;
          this.cachedPsAtMs = nowMs;
        }
        return entries;
      } finally {
        if (this.inFlightPsToken === token) {
          this.inFlightPsPromise = undefined;
          this.inFlightPsAtMs = undefined;
        }
      }
    })();

    this.inFlightPsPromise = fetchPromise;
    this.inFlightPsAtMs = nowMs;
    return fetchPromise;
  }

  async probeCommand(input: {
    readonly command: string;
    readonly commandKey: string;
    readonly cwd?: string;
    readonly hostPid?: number;
    readonly previousSample?: ProcessProbeSample;
    readonly nowMs?: number;
  }): Promise<ProcessProbeResult> {
    try {
      const command = typeof input.command === 'string' ? input.command : '';
      const commandKey = typeof input.commandKey === 'string' ? input.commandKey : '';
      if (command.trim().length === 0 && commandKey.trim().length === 0) {
        return { verdict: 'not_found' };
      }

      const nowMs = input.nowMs ?? Date.now();
      const entries = await this.loadPsEntries(nowMs);
      if (entries === undefined || entries.length === 0) {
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

      const initialResolved = resolveCandidateSelection(entries, signature, {
        command,
        commandKey,
        ...(input.hostPid === undefined ? {} : { hostPid: input.hostPid }),
      });

      if (initialResolved === undefined) {
        const trimmedCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
        if (trimmedCwd.length < 6 || !isWorkspaceBuildFallbackAllowed(command, commandKey)) {
          return { verdict: 'not_found' };
        }

        const candidatePids = collectWorkspaceFallbackCandidatePids(entries);
        if (candidatePids.length === 0) {
          return { verdict: 'not_found' };
        }

        if (candidatePids.length <= MAX_LSOF_INSPECT_PIDS) {
          const rawLsof = await this.runLsofInspectFn(candidatePids);
          if (rawLsof === undefined || rawLsof.trim().length === 0) {
            return { verdict: 'not_found' };
          }
          const lsofByPid = parseLsofInspectByPid(rawLsof);
          if (lsofByPid.size === 0) {
            return { verdict: 'not_found' };
          }
          return probeEntriesForCommand(entries, {
            ...input,
            lsofByPid,
          });
        }

        const cwdByPid = await this.resolveCwdsFn(candidatePids);
        if (cwdByPid.size === 0) {
          return { verdict: 'not_found' };
        }

        return probeEntriesForCommand(entries, {
          ...input,
          cwdByPid,
        });
      }

      const initialVerdict = evaluateSubtree(
        initialResolved.matched,
        initialResolved.subtree,
      ).verdict;
      const needCwdVerify =
        !initialResolved.matchedViaHostPid &&
        signature.cwd !== undefined &&
        !subtreeMentionsCwd(initialResolved.subtree, signature.cwd);
      const needBlockingInspect =
        initialVerdict === 'waiting_io_or_input' ||
        initialVerdict === 'single_core_high_cpu';

      if (!needCwdVerify && !needBlockingInspect) {
        return probeEntriesForCommand(entries, input);
      }

      const pidsToInspect = collectInspectPids(
        entries,
        signature,
        initialResolved.subtree,
        needCwdVerify,
      );
      const rawLsof = await this.runLsofInspectFn(pidsToInspect);
      const lsofByPid =
        rawLsof !== undefined && rawLsof.trim().length > 0
          ? parseLsofInspectByPid(rawLsof)
          : undefined;

      return probeEntriesForCommand(entries, {
        ...input,
        ...(lsofByPid === undefined ? {} : { lsofByPid }),
      });
    } catch {
      return { verdict: 'not_found' };
    }
  }
}
