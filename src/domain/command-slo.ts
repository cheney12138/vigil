/**
 * AgentPulse pure Command SLO, Anti-Pattern & Stalled Diagnosis Engine (Layer 2).
 *
 * Strictly pure & 0-I/O: no Node modules, no SQLite, no subprocesses.
 * Combines:
 *   1. Static command budget tiers (T0_instant .. T4_daemon_wait),
 *   2. Optional historical P95 baselines (injected from SmartFlow trace.db by an adapter),
 *   3. High-risk runaway/hang anti-patterns (broad dir scan, unexcluded grep -r, curl no timeout, etc.),
 *   4. Optional on-demand OS process probe verdict (injected by an adapter when over budget).
 */

import type {
  CommandAntiPatternCode,
  CommandBaselineStats,
  CommandBudgetTier,
  CommandHazardClass,
  CommandLivenessSeverity,
  CommandSloEvaluation,
  CommandStallSensitivity,
  ProcessProbeResult,
  StalledActionability,
  StalledCommandDiagnosis,
} from './types.js';
import { sanitizeWorkerDisplayTitle } from './prompt-cleaner.js';

interface TierBudgetSpec {
  readonly rank: number;
  readonly baseMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly exempt?: boolean;
}

const TIER_SPECS: Readonly<Record<CommandBudgetTier, TierBudgetSpec>> = {
  T0_instant: { rank: 0, baseMs: 15_000, minMs: 12_000, maxMs: 45_000 },
  T1_search: { rank: 1, baseMs: 25_000, minMs: 15_000, maxMs: 60_000 },
  T2_script_net: { rank: 2, baseMs: 60_000, minMs: 30_000, maxMs: 150_000 },
  T3_build_test: { rank: 3, baseMs: 240_000, minMs: 120_000, maxMs: 420_000 },
  T4_daemon_wait: { rank: 4, baseMs: 0, minMs: 0, maxMs: 0, exempt: true },
};

const MIN_BASELINE_SAMPLES = 12;

const HEAVY_SCRIPT_SUBCOMMANDS = new Set([
  'build',
  'test',
  'verify',
  'index',
  'sync',
  'release',
  'package',
  'lint',
  'typecheck',
  'bundle',
  'compile',
  'scan',
  'audit',
  'deploy',
  'analyze',
  'migrate',
  'check',
]);

const SCRIPT_FILE_EXTENSION_RE =
  /\.(?:json|ts|tsx|mts|cts|js|mjs|cjs|py|md|txt|yaml|yml|swift|java|xml|html|css|log|sql|sh|db)$/iu;

const SCRIPT_INSTANT_FLAGS = new Set(['--help', '-h', '--version', '-v']);
const SCRIPT_DAEMON_FLAGS = new Set([
  '--watch',
  '--serve',
  '--daemon',
  '--wait',
  '--until',
  '--poll',
  '--follow',
]);
const SCRIPT_DAEMON_DISABLED_VALUES = new Set(['0', 'false', 'no', 'off']);
const SCRIPT_MODE_FLAGS = new Set(['--full', '--all', '--release', '--check', '--verify']);

const SCRIPT_OPTION_VALUE_FLAGS = new Set([
  '-e',
  '-f',
  '-c',
  '-o',
  '-p',
  '-d',
  '-s',
  '-t',
  '-m',
  '-w',
  '-C',
  '-P',
  '-T',
  '--env',
  '--config',
  '--output',
  '--out',
  '--input',
  '--in',
  '--format',
  '--file',
  '--dir',
  '--path',
  '--cwd',
  '--project',
  '--projects',
  '--profile',
  '--target',
  '--mode',
  '--tag',
  '--name',
  '--id',
  '--token',
  '--url',
  '--host',
  '--port',
  '--timeout',
  '--limit',
  '--offset',
  '--filter',
  '--lang',
  '--locale',
  '--region',
  '--stage',
  '--namespace',
  '--workspace',
  '--branch',
  '--repo',
  '--settings',
  '--prefix',
  '--package',
  '--manifest-path',
]);

const INTERPRETER_BINS = new Set([
  'python',
  'python3',
  'node',
  'tsx',
  'ts-node',
  'bash',
  'sh',
  'zsh',
]);

const T3_PYTHON_MODULES = new Set([
  'pytest',
  'unittest',
  'mypy',
  'build',
  'pip',
  'pip3',
  'coverage',
  'tox',
  'nox',
  'compileall',
]);

const TIMEOUT_VALUE_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal']);

const INLINE_HEAVY_KEYWORDS_RE =
  /https?:\/\/|\b(?:http|requests|urllib|httpx|aiohttp|fetch|axios|curl|subprocess|popen|sleep|socket)\b/iu;

const NO_VERB_EXTRACTION_BINS = new Set([
  'ls',
  'cat',
  'cp',
  'mv',
  'rm',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'find',
  'head',
  'tail',
  'sed',
  'awk',
  'chmod',
  'chown',
  'mkdir',
  'touch',
  'stat',
  'wc',
  'echo',
  'printf',
  'curl',
  'mtcurl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'rsync',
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
  'sort',
  'uniq',
  'cut',
  'tr',
  'tee',
  'pwd',
  'jq',
  'which',
  'where',
  'type',
  'file',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'date',
  'id',
  'whoami',
  'uname',
  'pbcopy',
  'pbpaste',
  'ps',
  'pgrep',
  'fd',
  'ag',
  'ack',
  'mdfind',
  'sqlite3',
  'du',
  'df',
  'tree',
  'lsof',
  'sleep',
  'kill',
  'pkill',
  'test',
  'open',
  'tar',
  'zip',
  'unzip',
  'gzip',
  'http',
  'pytest',
  'vitest',
  'jest',
  'playwright',
  'eslint',
  'prettier',
  'ruff',
  'mypy',
  'flake8',
  'tsc',
  'make',
  'cmake',
  'webpack',
  'rollup',
  'esbuild',
  'tsup',
  'turbo',
  'rspack',
  'parcel',
  'watch',
  'nodemon',
  'vite',
]);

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
]);

const XARGS_VALUE_FLAGS = new Set([
  '-n',
  '-P',
  '-I',
  '-J',
  '-L',
  '-s',
  '-d',
  '-E',
  '--max-args',
  '--max-procs',
  '--replace',
  '--delimiter',
  '--eof',
  '--max-chars',
  '--max-lines',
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

const SUBCOMMAND_BINS = new Set([
  'git',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'pnpx',
  'bunx',
  'swift',
  'cargo',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
  'docker',
  'pod',
  'brew',
  'mcak',
  'sf',
  'go',
  'uv',
  'pip',
  'pip3',
  'launchctl',
]);

const VALUE_TAKING_FLAGS = new Set([
  '-pl',
  '-s',
  '-f',
  '-P',
  '-T',
  '-C',
  '-w',
  '-p',
  '-c',
  '--projects',
  '--settings',
  '--file',
  '--prefix',
  '--workspace',
  '--filter',
  '--package',
  '--manifest-path',
]);

const JVM_BUILD_GOALS = new Set([
  'compile',
  'test-compile',
  'test',
  'package',
  'install',
  'verify',
  'build',
  'check',
  'assemble',
  'bootrun',
]);

const STREAM_PIPE_FILTER_BINS = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'awk',
  'sed',
]);

const T0_COMMANDS = new Set([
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
  'sort',
  'uniq',
  'cut',
  'tr',
  'tee',
  'mkdir',
  'touch',
  'chmod',
  'rm',
  'cp',
  'mv',
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'sed',
  'awk',
  'stat',
  'jq',
  'which',
  'where',
  'type',
  'file',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'date',
  'id',
  'whoami',
  'uname',
  'pbcopy',
  'pbpaste',
  'ps',
  'pgrep',
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git show',
  'git rev-parse',
  'git config',
  'git tag',
  'git remote',
  'git stash',
]);

const T1_COMMANDS = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'find',
  'fd',
  'ag',
  'ack',
  'mdfind',
  'sqlite3',
  'du',
  'df',
  'tree',
  'lsof',
  'git grep',
]);

const T2_COMMANDS = new Set([
  'curl',
  'mtcurl',
  'wget',
  'http',
  'python',
  'python3',
  'node',
  'tsx',
  'ts-node',
  'tsc',
  'npx tsc',
  'npx tsx',
  'eslint',
  'npx eslint',
  'prettier',
  'ruff',
  'mypy',
  'flake8',
  'go vet',
  'git fetch',
  'git pull',
  'git push',
  'git clone',
  'oa-skills',
  'gh',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'bash',
  'sh',
  'zsh',
  'npm run typecheck',
  'npm run lint',
  'npm run check:purity',
]);

const T3_COMMANDS = new Set([
  'swift build',
  'swift test',
  'swift package',
  'swift run',
  'xcodebuild',
  'npm install',
  'npm ci',
  'npm test',
  'npm run build',
  'npm run test',
  'npm run sf',
  'pnpm install',
  'pnpm build',
  'pnpm test',
  'yarn install',
  'yarn build',
  'yarn test',
  'vitest',
  'npx vitest',
  'jest',
  'npx jest',
  'pytest',
  'playwright',
  'npx playwright',
  'cargo build',
  'cargo test',
  'cargo check',
  'mvn',
  'mvn test',
  'mvn package',
  'mvn install',
  'mvn compile',
  'mvnw',
  'mvnw test',
  'mvnw package',
  'mvnw install',
  'mvnw compile',
  'gradle',
  'gradlew',
  'docker build',
  'docker compose',
  'brew install',
  'brew upgrade',
  'pod install',
  'pod update',
  'mcak dev',
  'mcak release',
  'sf sync',
  'sf mine',
  'make',
  'cmake',
  'go build',
  'go test',
  'pip install',
  'pip3 install',
  'uv sync',
  'webpack',
  'rollup',
  'esbuild',
  'tsup',
  'turbo',
  'rspack',
  'parcel',
]);

const T4_DEV_SCRIPTS = new Set(['dev', 'start', 'serve', 'watch', 'preview', 'storybook']);

const NON_COMMAND_TOKENS = new Set([
  '#',
  '{',
  '}',
  '(',
  ')',
  '!',
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'in',
  'do',
  'done',
  'while',
  'until',
  'case',
  'esac',
  'function',
  'select',
  'import',
  'from',
  'def',
  'class',
  'return',
  'const',
  'let',
  'var',
  'try',
  'except',
  'finally',
  'pass',
  'break',
  'continue',
]);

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

const GENERIC_BUILD_VERBS = new Set([
  'build',
  'compile',
  'bundle',
  'package',
  'release',
  'test',
  'e2e',
]);

const GENERIC_CLI_BUILD_VERBS = new Set(['build', 'compile', 'bundle', 'release']);

interface ParsedSegment {
  readonly raw: string;
  readonly tokens: readonly string[];
  readonly bin: string;
  readonly commandKey: string;
  readonly familyKey?: string;
  readonly displayLabel: string;
  readonly tier: CommandBudgetTier;
  readonly receivesPipeInput: boolean;
  readonly pipedToHead: boolean;
  readonly isSetupOrSink: boolean;
  readonly isInterpreterOrScript: boolean;
  readonly hadTimeoutWrapper?: boolean;
}

export interface CommandBaselineKeys {
  readonly primaryKey: string;
  readonly familyKey?: string;
  readonly displayLabel: string;
}

/**
 * Finds an unquoted shell heredoc operator (`<<` or `<<-`) outside comments and here-strings (`<<<`).
 */
function findUnquotedHeredocOpener(
  line: string,
): { readonly allowTabIndent: boolean; readonly delimiter: string } | undefined {
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/u.test(line[i - 1]!))) {
      break;
    }
    if (
      ch === '<' &&
      line[i + 1] === '<' &&
      line[i + 2] !== '<' &&
      (i === 0 || line[i - 1] !== '<')
    ) {
      const match = /^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/u.exec(line.slice(i));
      if (match !== null) {
        return {
          allowTabIndent: match[1] === '-',
          delimiter: match[3]!,
        };
      }
    }
  }

  return undefined;
}

/**
 * Strips heredoc bodies from a shell command while keeping the opener line
 * (e.g. `python3 - << 'EOF'`). When a closing delimiter is missing (such as
 * truncated trace DB commands), drops trailing lines after the opener to avoid
 * mis-parsing body lines as shell commands.
 */
function stripHeredocBodies(rawCommand: string): string {
  if (!rawCommand.includes('<<')) {
    return rawCommand;
  }

  const lines = rawCommand.split('\n');
  const outLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const opener = findUnquotedHeredocOpener(line);
    if (opener === undefined) {
      outLines.push(line);
      i += 1;
      continue;
    }

    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const normalized = lines[j]!.replace(/\r$/u, '');
      const candidate = opener.allowTabIndent ? normalized.replace(/^\t+/u, '') : normalized;
      if (candidate === opener.delimiter) {
        endIdx = j;
        break;
      }
    }

    outLines.push(line);
    if (endIdx < 0) {
      break;
    }
    i = endIdx + 1;
  }

  return outLines.join('\n');
}

type SubshellFrame =
  | { readonly kind: 'cmdsub'; readonly outerQuote: '"' | null; parenDepth: number }
  | { readonly kind: 'backtick'; readonly outerQuote: '"' | null };

/**
 * Splits a shell command line into segments on `;`, `&&`, `||`, `|`, and `\n`
 * in O(N) time while respecting single/double quotes, backslash escapes,
 * `$(...)` command substitutions, backticks, heredocs, and unquoted `#` comments.
 */
function splitShellSegments(rawCommand: string): { text: string; fromPipe: boolean; toPipe: boolean }[] {
  const input = stripHeredocBodies(rawCommand).slice(0, 4096);
  const result: { text: string; fromPipe: boolean; toPipe: boolean }[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let prevWasPipe = false;
  const frames: SubshellFrame[] = [];

  const pushSegment = (toPipe: boolean): void => {
    const trimmed = buf.trim();
    if (trimmed.length > 0) {
      result.push({ text: trimmed, fromPipe: prevWasPipe, toPipe });
    }
    buf = '';
    prevWasPipe = toPipe;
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
      if (
        ch === '#' &&
        top.kind === 'cmdsub' &&
        i > 0 &&
        /\s/u.test(input[i - 1]!)
      ) {
        while (i + 1 < input.length && input[i + 1] !== '\n') {
          i += 1;
        }
        continue;
      }
      buf += ch;
      continue;
    }
    if (
      ch === '#' &&
      (buf.trim().length === 0 || (i > 0 && /\s/u.test(input[i - 1]!)))
    ) {
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      if (buf.trim().length > 0 && i < input.length && input[i] === '\n') {
        pushSegment(false);
      }
      continue;
    }
    const next = input[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSegment(false);
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      pushSegment(false);
      continue;
    }
    if (ch === '|') {
      pushSegment(true);
      continue;
    }
    buf += ch;
  }
  pushSegment(false);
  return result;
}

/** Simple O(N) shell word tokenizer preserving quote stripping and `$(...)`/backtick grouping. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  const frames: SubshellFrame[] = [];

  const flush = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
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
      if (frames.length > 0) current += ch;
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
  const eq = token.indexOf('=');
  if (eq <= 0) return false;
  for (let i = 0; i < eq; i += 1) {
    const code = token.charCodeAt(i);
    const isValid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57 && i > 0) ||
      code === 95;
    if (!isValid) return false;
  }
  return true;
}

function stripRedirections(tokens: readonly string[]): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (/^(?:\d*>>?|\d*<&|\d*>&|&>>?|<<?<?)$/u.test(tok)) {
      i += 1;
      continue;
    }
    if (/^(?:\d*>>?|\d*<&|\d*>&|&>>?)\S+/u.test(tok)) {
      continue;
    }
    cleaned.push(tok);
  }
  return cleaned;
}

function normalizeBin(token: string): string {
  const stripped = token.replace(/^[({]+/u, '');
  const slash = stripped.lastIndexOf('/');
  return (slash >= 0 ? stripped.slice(slash + 1) : stripped).toLowerCase();
}

function normalizeSafeKeyPart(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:@/-]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
}

function getBasenamePreservingCase(pathStr: string): string {
  const trimmed = pathStr.trim().replace(/\/+$/u, '');
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function resolveScriptFamilyFromExtensionOrBin(
  fileOrExt: string,
  interpreterBin?: string,
): string | undefined {
  const lower = fileOrExt.toLowerCase();
  if (lower.endsWith('.py')) return 'python3:script';
  if (
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.ts') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts')
  ) {
    return 'node:script';
  }
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) {
    return 'bash:script';
  }
  if (interpreterBin === 'python' || interpreterBin === 'python3') return 'python3:script';
  if (interpreterBin === 'node' || interpreterBin === 'tsx' || interpreterBin === 'ts-node') {
    return 'node:script';
  }
  if (interpreterBin === 'bash' || interpreterBin === 'sh' || interpreterBin === 'zsh') {
    return 'bash:script';
  }
  return undefined;
}

function isDirectScriptFileBin(rawFirstToken: string, bin: string): boolean {
  if (INTERPRETER_BINS.has(bin)) return false;
  if (
    bin.endsWith('.py') ||
    bin.endsWith('.sh') ||
    bin.endsWith('.bash') ||
    bin.endsWith('.zsh') ||
    bin.endsWith('.js') ||
    bin.endsWith('.mjs') ||
    bin.endsWith('.cjs') ||
    bin.endsWith('.ts') ||
    bin.endsWith('.mts') ||
    bin.endsWith('.cts')
  ) {
    return true;
  }
  return rawFirstToken.startsWith('./') && bin.includes('.');
}

interface InterpreterParseResult {
  readonly commandKey: string;
  readonly familyKey?: string;
  readonly displayLabel: string;
  readonly tierOverride?: CommandBudgetTier;
  readonly hasInlineOrModuleOrScript: boolean;
  readonly hasVersionOrHelp: boolean;
}

interface ScriptSubcommandInfo {
  readonly suffix: string;
  readonly tierOverride?: CommandBudgetTier;
}

function isNonPathSubcommandToken(tok: string): boolean {
  if (tok.startsWith('-')) return false;
  if (tok.includes('/') || tok.includes('\\')) return false;
  if (SCRIPT_FILE_EXTENSION_RE.test(tok)) return false;
  if (!/^[a-z][a-z0-9:_-]{1,23}$/iu.test(tok)) return false;
  if (/^\d+$/u.test(tok) || /^0x[0-9a-f]+$/iu.test(tok)) return false;
  if (/^[0-9a-f]+$/iu.test(tok) && /\d/u.test(tok)) return false;
  if (tok.length >= 6 && /^[0-9a-f]+$/iu.test(tok)) return false;
  return true;
}

function findScriptDaemonWaitFlag(
  tokens: readonly string[],
  startIndex: number,
): string | undefined {
  for (let i = Math.max(0, startIndex); i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    const lower = tok.toLowerCase();
    if (!lower.startsWith('--')) continue;

    const eqIdx = lower.indexOf('=');
    const flagName = eqIdx >= 0 ? lower.slice(0, eqIdx) : lower;
    if (!SCRIPT_DAEMON_FLAGS.has(flagName)) continue;

    if (eqIdx >= 0) {
      const inlineVal = lower.slice(eqIdx + 1).trim();
      if (SCRIPT_DAEMON_DISABLED_VALUES.has(inlineVal)) {
        continue;
      }
      return flagName;
    }

    if (
      (flagName === '--wait' || flagName === '--poll') &&
      i + 1 < tokens.length &&
      SCRIPT_DAEMON_DISABLED_VALUES.has(tokens[i + 1]!.trim().toLowerCase())
    ) {
      i += 1;
      continue;
    }
    return flagName;
  }
  return undefined;
}

function extractScriptSubcommandOrMode(
  tokens: readonly string[],
  startIndex: number,
): ScriptSubcommandInfo | undefined {
  const limit = Math.min(tokens.length, startIndex + 3);
  for (let i = startIndex; i < limit; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    const lower = tok.toLowerCase();
    if (SCRIPT_INSTANT_FLAGS.has(lower)) {
      return { suffix: lower, tierOverride: 'T0_instant' };
    }
    if (lower.startsWith('-')) {
      if (
        (SCRIPT_OPTION_VALUE_FLAGS.has(tok) || SCRIPT_OPTION_VALUE_FLAGS.has(lower)) &&
        !lower.includes('=') &&
        i + 1 < tokens.length &&
        !tokens[i + 1]!.startsWith('-')
      ) {
        i += 1;
      }
      continue;
    }
    break;
  }

  const daemonFlag = findScriptDaemonWaitFlag(tokens, startIndex);
  if (daemonFlag !== undefined) {
    return { suffix: daemonFlag, tierOverride: 'T4_daemon_wait' };
  }

  let leadingModeFlag: string | undefined;

  for (let i = startIndex; i < limit; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    const lower = tok.toLowerCase();

    if (SCRIPT_MODE_FLAGS.has(lower)) {
      leadingModeFlag ??= lower;
      continue;
    }
    if (lower.startsWith('-')) {
      if (
        (SCRIPT_OPTION_VALUE_FLAGS.has(tok) || SCRIPT_OPTION_VALUE_FLAGS.has(lower)) &&
        !lower.includes('=') &&
        i + 1 < tokens.length &&
        !tokens[i + 1]!.startsWith('-')
      ) {
        i += 1;
      }
      continue;
    }
    if (isNonPathSubcommandToken(tok)) {
      const suffix = normalizeSafeKeyPart(tok);
      if (suffix.length > 0) {
        return {
          suffix,
          ...(HEAVY_SCRIPT_SUBCOMMANDS.has(suffix)
            ? { tierOverride: 'T3_build_test' as const }
            : {}),
        };
      }
    }
    break;
  }

  if (leadingModeFlag !== undefined) {
    const bare = leadingModeFlag.replace(/^--/u, '');
    return {
      suffix: leadingModeFlag,
      ...(HEAVY_SCRIPT_SUBCOMMANDS.has(bare)
        ? { tierOverride: 'T3_build_test' as const }
        : {}),
    };
  }
  return undefined;
}

function parseInterpreterInvocation(
  bin: string,
  tokens: readonly string[],
  rawSegment: string,
): InterpreterParseResult {
  const isPython = bin === 'python' || bin === 'python3';
  const isNodeFamily = bin === 'node' || bin === 'tsx' || bin === 'ts-node';
  const isShell = bin === 'bash' || bin === 'sh' || bin === 'zsh';
  const hasHeredoc = findUnquotedHeredocOpener(rawSegment) !== undefined;

  let hasVersionOrHelp = false;
  let inlineMode = false;
  let moduleName: string | undefined;
  let moduleTokenIndex = -1;
  let scriptToken: string | undefined;
  let scriptTokenIndex = -1;
  let hasStdinDash = false;
  let tsxWatch = false;

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      if (i + 1 < tokens.length) {
        scriptToken = tokens[i + 1];
        scriptTokenIndex = i + 1;
      }
      break;
    }

    if (
      tok === '-V' ||
      tok === '--version' ||
      tok === '-VV' ||
      tok === '-h' ||
      tok === '--help' ||
      (isNodeFamily && tok === '-v')
    ) {
      hasVersionOrHelp = true;
      continue;
    }

    if (isPython) {
      if (tok === '-c' || (tok.startsWith('-c') && tok.length > 2)) {
        inlineMode = true;
        break;
      }
      if (tok === '-m') {
        moduleName = tokens[i + 1];
        moduleTokenIndex = i + 1;
        break;
      }
      if (tok.startsWith('-m') && tok.length > 2) {
        moduleName = tok.slice(2);
        moduleTokenIndex = i;
        break;
      }
      if (tok === '-W' || tok === '-X' || tok === '--check-hash-based-pycs') {
        i += 1;
        continue;
      }
    } else if (isNodeFamily) {
      if (
        tok === '-e' ||
        tok === '--eval' ||
        tok.startsWith('--eval=') ||
        (tok.startsWith('-e') && tok.length > 2) ||
        tok === '-p' ||
        tok === '--print' ||
        tok.startsWith('--print=') ||
        (tok.startsWith('-p') && tok.length > 2)
      ) {
        inlineMode = true;
        break;
      }
      if (
        tok === '-r' ||
        tok === '--require' ||
        tok === '--import' ||
        tok === '--loader' ||
        tok === '--experimental-loader' ||
        tok === '--env-file' ||
        tok === '--conditions' ||
        tok === '-C' ||
        tok === '--input-type' ||
        tok === '--title'
      ) {
        i += 1;
        continue;
      }
    } else if (isShell) {
      if (
        tok === '-c' ||
        tok === '-s' ||
        /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(tok)
      ) {
        inlineMode = true;
        break;
      }
      if (/^[-+][a-zA-Z]*o$/u.test(tok)) {
        i += 1;
        continue;
      }
    }

    if (tok === '-') {
      hasStdinDash = true;
      break;
    }
    if (tok.startsWith('-')) {
      continue;
    }
    if (bin === 'tsx' && tok.toLowerCase() === 'watch') {
      tsxWatch = true;
      continue;
    }
    scriptToken = tok;
    scriptTokenIndex = i;
    break;
  }

  if (tsxWatch) {
    return {
      commandKey: scriptToken !== undefined ? `script:${normalizeSafeKeyPart(getBasenamePreservingCase(scriptToken))}` : 'tsx watch',
      familyKey: 'node:script',
      displayLabel: scriptToken !== undefined ? `${bin} watch ${getBasenamePreservingCase(scriptToken)}` : `${bin} watch`,
      tierOverride: 'T4_daemon_wait',
      hasInlineOrModuleOrScript: true,
      hasVersionOrHelp,
    };
  }

  if (hasHeredoc || (hasStdinDash && rawSegment.includes('<<'))) {
    return {
      commandKey: `${bin}:heredoc`,
      displayLabel: `${bin}:heredoc`,
      tierOverride: 'T2_script_net',
      hasInlineOrModuleOrScript: true,
      hasVersionOrHelp,
    };
  }

  if (inlineMode) {
    const isShortLightInline =
      rawSegment.length < 400 && !INLINE_HEAVY_KEYWORDS_RE.test(rawSegment);
    return {
      commandKey: `${bin}:inline`,
      displayLabel: `${bin} -c`,
      tierOverride: isShortLightInline ? 'T0_instant' : 'T2_script_net',
      hasInlineOrModuleOrScript: true,
      hasVersionOrHelp,
    };
  }

  if (hasStdinDash) {
    return {
      commandKey: `${bin}:inline`,
      displayLabel: `${bin} -`,
      tierOverride: 'T2_script_net',
      hasInlineOrModuleOrScript: true,
      hasVersionOrHelp,
    };
  }

  if (moduleName !== undefined && moduleName.trim().length > 0) {
    const modSafe = normalizeSafeKeyPart(moduleName);
    const topMod = modSafe.split('.')[0] ?? modSafe;
    const daemonFlag =
      moduleTokenIndex >= 0
        ? findScriptDaemonWaitFlag(tokens, moduleTokenIndex + 1)
        : undefined;
    const tierOverride: CommandBudgetTier =
      daemonFlag !== undefined
        ? 'T4_daemon_wait'
        : T3_PYTHON_MODULES.has(modSafe) || T3_PYTHON_MODULES.has(topMod)
          ? 'T3_build_test'
          : 'T2_script_net';
    const commandKey = `${bin} -m ${modSafe}`;
    return {
      commandKey,
      familyKey: `${bin}:module`,
      displayLabel: commandKey,
      tierOverride,
      hasInlineOrModuleOrScript: true,
      hasVersionOrHelp,
    };
  }

  if (scriptToken !== undefined) {
    const skeletonMatch = /^<PATH(?::([^>]+))?>$/iu.exec(scriptToken.trim());
    if (skeletonMatch !== null) {
      const extHint = skeletonMatch[1] ?? '';
      const skeletonFamily =
        resolveScriptFamilyFromExtensionOrBin(extHint, bin) ?? `${bin}:script`;
      return {
        commandKey: skeletonFamily,
        displayLabel: `${bin} script`,
        tierOverride: 'T2_script_net',
        hasInlineOrModuleOrScript: true,
        hasVersionOrHelp,
      };
    }

    const baseRaw = getBasenamePreservingCase(scriptToken);
    const safeBase = normalizeSafeKeyPart(baseRaw);
    if (safeBase.length > 0) {
      const familyKey = resolveScriptFamilyFromExtensionOrBin(safeBase, bin);
      const subInfo =
        scriptTokenIndex >= 0
          ? extractScriptSubcommandOrMode(tokens, scriptTokenIndex + 1)
          : undefined;
      const commandKey =
        subInfo !== undefined ? `script:${safeBase}:${subInfo.suffix}` : `script:${safeBase}`;
      return {
        commandKey,
        ...(familyKey === undefined ? {} : { familyKey }),
        displayLabel: `${bin} ${baseRaw}`,
        ...(subInfo?.tierOverride === undefined ? {} : { tierOverride: subInfo.tierOverride }),
        hasInlineOrModuleOrScript: true,
        hasVersionOrHelp,
      };
    }
  }

  return {
    commandKey: bin,
    displayLabel: bin,
    ...(hasVersionOrHelp ? { tierOverride: 'T0_instant' as const } : {}),
    hasInlineOrModuleOrScript: false,
    hasVersionOrHelp,
  };
}

function extractShellInlineCommand(tokens: readonly string[]): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') return undefined;
    if (tok === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(tok)) {
      const next = tokens[i + 1];
      return next !== undefined && next.trim().length > 0 ? next : undefined;
    }
    if (/^[-+][a-zA-Z]*o$/u.test(tok)) {
      i += 1;
      continue;
    }
    if (!tok.startsWith('-')) return undefined;
  }
  return undefined;
}

function classifySegment(
  rawSegment: string,
  fromPipe: boolean,
  pipedToHead: boolean,
  outerHadTimeout = false,
): ParsedSegment | undefined {
  const allTokens = stripRedirections(tokenizeSegment(rawSegment));
  let idx = 0;
  let hadTimeoutWrapper = outerHadTimeout;

  while (idx < allTokens.length) {
    const tok = allTokens[idx]!;
    if (CONTROL_FLOW_PREFIX_TOKENS.has(tok.toLowerCase())) {
      idx += 1;
      continue;
    }
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    const lower = normalizeBin(tok);
    if (WRAPPER_BINS.has(lower)) {
      idx += 1;
      while (idx < allTokens.length && allTokens[idx]!.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    if (lower === 'timeout' || lower === 'gtimeout') {
      hadTimeoutWrapper = true;
      idx += 1;
      while (idx < allTokens.length && allTokens[idx]!.startsWith('-')) {
        const flag = allTokens[idx]!;
        idx += 1;
        if (TIMEOUT_VALUE_FLAGS.has(flag) && idx < allTokens.length) {
          idx += 1;
        }
      }
      if (idx < allTokens.length && /^\d+(?:\.\d+)?[smhd]?$/iu.test(allTokens[idx]!)) {
        idx += 1;
      }
      continue;
    }
    if (lower === 'xargs') {
      let nextIdx = idx + 1;
      while (nextIdx < allTokens.length && allTokens[nextIdx]!.startsWith('-')) {
        const flag = allTokens[nextIdx]!;
        nextIdx += 1;
        if (XARGS_VALUE_FLAGS.has(flag) && nextIdx < allTokens.length) {
          nextIdx += 1;
        }
      }
      if (nextIdx < allTokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }
    break;
  }

  const tokens = allTokens.slice(idx);
  const first = tokens[0];
  if (first === undefined) return undefined;

  const bin = normalizeBin(first);
  const isValidExecBin =
    bin === '.' ||
    (/^[a-z0-9._:@/+-]+$/u.test(bin) && /[a-z]/u.test(bin) && !bin.startsWith('-'));
  if (
    bin.length === 0 ||
    bin.startsWith('#') ||
    NON_COMMAND_TOKENS.has(bin) ||
    !isValidExecBin
  ) {
    return undefined;
  }

  const isStreamPipeFilter =
    fromPipe && STREAM_PIPE_FILTER_BINS.has(bin) && !hasRecursiveFlag(bin, tokens);

  let commandKey: string;
  let familyKey: string | undefined;
  let displayLabel: string;
  let tier: CommandBudgetTier;
  let isInterpreterOrScript = false;

  if (INTERPRETER_BINS.has(bin)) {
    isInterpreterOrScript = true;
    const interp = parseInterpreterInvocation(bin, tokens, rawSegment);
    commandKey = interp.commandKey;
    familyKey = interp.familyKey;
    displayLabel = interp.displayLabel;
    tier = interp.tierOverride ?? classifyCommandTier(bin, commandKey, tokens);
  } else if (isDirectScriptFileBin(first, bin)) {
    isInterpreterOrScript = true;
    const baseRaw = getBasenamePreservingCase(first);
    const safeBase = normalizeSafeKeyPart(baseRaw) || bin;
    const subInfo = extractScriptSubcommandOrMode(tokens, 1);
    commandKey =
      subInfo !== undefined ? `script:${safeBase}:${subInfo.suffix}` : `script:${safeBase}`;
    familyKey = resolveScriptFamilyFromExtensionOrBin(safeBase);
    displayLabel = baseRaw;
    tier = subInfo?.tierOverride ?? classifyCommandTier(bin, bin, tokens);
  } else if (bin === 'uv') {
    const uvParsed = extractUvCommand(tokens);
    commandKey = uvParsed.commandKey;
    familyKey = uvParsed.familyKey;
    displayLabel = uvParsed.displayLabel;
    isInterpreterOrScript = uvParsed.isScript;
    tier = uvParsed.tierOverride ?? classifyCommandTier(bin, commandKey, tokens);
  } else {
    const subcommand = extractSubcommand(bin, tokens);
    let baseKey = subcommand === undefined ? bin : `${bin} ${subcommand}`;
    if (
      bin === 'swift' &&
      baseKey === 'swift test' &&
      tokens.some((t) => t === '--filter' || t.startsWith('--filter='))
    ) {
      baseKey = 'swift test:filtered';
    } else if (
      (bin === 'mvn' || bin === 'mvnw') &&
      (baseKey === `${bin} test` || baseKey === `${bin} package`) &&
      tokens.some(
        (t) =>
          t === '-pl' ||
          t === '--projects' ||
          t.startsWith('-pl=') ||
          t.startsWith('--projects='),
      )
    ) {
      baseKey = `${baseKey}:scoped`;
    } else if (
      (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') &&
      baseKey.startsWith(`${bin} run `)
    ) {
      if (tokens.some((t) => t === '--all')) {
        baseKey = `${baseKey}:--all`;
      } else if (tokens.some((t) => t === '--full')) {
        baseKey = `${baseKey}:--full`;
      } else if (tokens.some((t) => t === '--filter' || t.startsWith('--filter='))) {
        baseKey = `${baseKey}:--filter`;
      }
    }
    commandKey = baseKey;
    displayLabel = commandKey;
    if (
      subcommand !== undefined &&
      bin !== 'npx' &&
      bin !== 'pnpx' &&
      bin !== 'bunx'
    ) {
      familyKey = bin;
    }
    tier = isStreamPipeFilter
      ? 'T0_instant'
      : classifyCommandTier(bin, commandKey, tokens);
  }

  const isSetupOrSink =
    isStreamPipeFilter || (SETUP_OR_SINK_BINS.has(bin) && tier === 'T0_instant');

  return {
    raw: rawSegment,
    tokens,
    bin,
    commandKey,
    ...(familyKey === undefined ? {} : { familyKey }),
    displayLabel,
    tier,
    receivesPipeInput: fromPipe,
    pipedToHead,
    isSetupOrSink,
    isInterpreterOrScript,
    ...(hadTimeoutWrapper ? { hadTimeoutWrapper: true } : {}),
  };
}

function collectPositionalArgs(tokens: readonly string[], startIndex: number): string[] {
  const args: string[] = [];
  for (let i = Math.max(0, startIndex); i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      for (let j = i + 1; j < tokens.length; j += 1) {
        args.push(tokens[j]!);
      }
      break;
    }
    if (VALUE_TAKING_FLAGS.has(tok)) {
      if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (!tok.startsWith('-')) {
      args.push(tok);
    }
  }
  return args;
}

function extractUvCommand(tokens: readonly string[]): {
  readonly commandKey: string;
  readonly familyKey?: string;
  readonly displayLabel: string;
  readonly isScript: boolean;
  readonly tierOverride?: CommandBudgetTier;
} {
  const args = collectPositionalArgs(tokens, 1);
  const sub = args[0]?.toLowerCase();
  if (sub === undefined || sub.includes('/')) {
    return { commandKey: 'uv', displayLabel: 'uv', isScript: false };
  }
  if (sub === 'run') {
    const target = args[1];
    if (target === undefined) {
      return { commandKey: 'uv run', familyKey: 'uv', displayLabel: 'uv run', isScript: false };
    }
    const targetLower = target.toLowerCase();
    if (
      targetLower.includes('/') ||
      targetLower.endsWith('.py') ||
      targetLower.endsWith('.sh')
    ) {
      const baseRaw = getBasenamePreservingCase(target);
      const safeBase = normalizeSafeKeyPart(baseRaw);
      const familyKey = resolveScriptFamilyFromExtensionOrBin(safeBase, 'python3');
      const targetIdx = tokens.indexOf(target, 1);
      const daemonFlag =
        targetIdx >= 0 ? findScriptDaemonWaitFlag(tokens, targetIdx + 1) : undefined;
      return {
        commandKey: daemonFlag !== undefined ? `script:${safeBase}:${daemonFlag}` : `script:${safeBase}`,
        ...(familyKey === undefined ? {} : { familyKey }),
        displayLabel: `uv run ${baseRaw}`,
        isScript: true,
        tierOverride: daemonFlag !== undefined ? 'T4_daemon_wait' : 'T2_script_net',
      };
    }
    if (targetLower === 'python' || targetLower === 'python3') {
      const pyArgs = args.slice(2);
      const scriptArg = pyArgs.find((a) => !a.startsWith('-'));
      if (scriptArg !== undefined && (scriptArg.includes('/') || scriptArg.endsWith('.py'))) {
        const baseRaw = getBasenamePreservingCase(scriptArg);
        const safeBase = normalizeSafeKeyPart(baseRaw);
        const scriptIdx = tokens.indexOf(scriptArg, 1);
        const daemonFlag =
          scriptIdx >= 0 ? findScriptDaemonWaitFlag(tokens, scriptIdx + 1) : undefined;
        return {
          commandKey: daemonFlag !== undefined ? `script:${safeBase}:${daemonFlag}` : `script:${safeBase}`,
          familyKey: 'python3:script',
          displayLabel: `uv run ${targetLower} ${baseRaw}`,
          isScript: true,
          tierOverride: daemonFlag !== undefined ? 'T4_daemon_wait' : 'T2_script_net',
        };
      }
      return {
        commandKey: `uv run ${targetLower}`,
        familyKey: 'uv',
        displayLabel: `uv run ${targetLower}`,
        isScript: false,
      };
    }
    const safeTarget = normalizeSafeKeyPart(targetLower);
    const tierOverride: CommandBudgetTier | undefined = T3_COMMANDS.has(safeTarget)
      ? 'T3_build_test'
      : T2_COMMANDS.has(safeTarget)
        ? 'T2_script_net'
        : undefined;
    return {
      commandKey: `uv run ${safeTarget}`,
      familyKey: 'uv',
      displayLabel: `uv run ${safeTarget}`,
      isScript: false,
      ...(tierOverride === undefined ? {} : { tierOverride }),
    };
  }
  return {
    commandKey: `uv ${sub}`,
    familyKey: 'uv',
    displayLabel: `uv ${sub}`,
    isScript: false,
  };
}

function extractSubcommand(bin: string, tokens: readonly string[]): string | undefined {
  const args = collectPositionalArgs(tokens, 1);
  if (args.length === 0) {
    return undefined;
  }

  if (!SUBCOMMAND_BINS.has(bin) && bin !== 'hc') {
    if (NO_VERB_EXTRACTION_BINS.has(bin)) {
      return undefined;
    }
    const rawFirst = args[0]!;
    if (
      !rawFirst.includes('/') &&
      !rawFirst.includes('.') &&
      /^[a-z][a-z0-9:_-]{1,23}$/u.test(rawFirst)
    ) {
      return rawFirst;
    }
    return undefined;
  }

  if (bin === 'mvn' || bin === 'mvnw' || bin === 'gradle' || bin === 'gradlew') {
    const goals = args.map((a) => a.toLowerCase()).filter((a) => !a.includes('/'));
    if ((bin === 'mvn' || bin === 'mvnw') && goals.includes('spring-boot:run')) {
      return 'spring-boot:run';
    }
    if ((bin === 'gradle' || bin === 'gradlew') && goals.includes('bootrun')) {
      return 'bootrun';
    }
    const lifecycle = goals.find((goal) => JVM_BUILD_GOALS.has(goal));
    return lifecycle ?? goals[0];
  }

  const sub = args[0]!.toLowerCase();
  if (bin === 'hc') {
    return sub;
  }
  if (sub.includes('/')) {
    return undefined;
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') && sub === 'run') {
    const scriptName = args[1]?.toLowerCase();
    return scriptName !== undefined && !scriptName.includes('/') ? `run ${scriptName}` : 'run';
  }
  if (bin === 'npx' || bin === 'pnpx' || bin === 'bunx') {
    const twoWord = `${bin} ${sub}`;
    if (T2_COMMANDS.has(twoWord) || T3_COMMANDS.has(twoWord)) {
      return sub;
    }
    const secondArg = args[1]?.toLowerCase();
    if (
      secondArg !== undefined &&
      !secondArg.includes('/') &&
      GENERIC_BUILD_VERBS.has(secondArg)
    ) {
      return `${sub} ${secondArg}`;
    }
  }
  return sub;
}

function classifyCommandTier(
  bin: string,
  commandKey: string,
  tokens: readonly string[],
): CommandBudgetTier {
  // T4 explicit daemons / long waits
  if (
    bin === 'watch' ||
    bin === 'nodemon' ||
    bin === 'vite' ||
    commandKey === 'hc wait' ||
    commandKey === 'mvn spring-boot:run' ||
    commandKey === 'mvnw spring-boot:run' ||
    commandKey === 'gradle bootrun' ||
    commandKey === 'gradlew bootrun'
  ) {
    return 'T4_daemon_wait';
  }
  if (bin === 'mvn' || bin === 'mvnw' || bin === 'gradle' || bin === 'gradlew') {
    return 'T3_build_test';
  }
  if (bin === 'tail' && tokens.some((t) => t === '-f' || t === '-F' || t === '--follow')) {
    return 'T4_daemon_wait';
  }
  if (bin === 'sleep') {
    const seconds = Number(tokens[1]);
    if (Number.isFinite(seconds) && seconds >= 15) {
      return 'T4_daemon_wait';
    }
    return 'T0_instant';
  }
  const baseCommandKey = commandKey.replace(/:(?:filtered|scoped|--all|--full|--filter)$/u, '');
  if (
    commandKey.startsWith('npm run ') ||
    commandKey.startsWith('pnpm run ') ||
    commandKey.startsWith('yarn run ') ||
    commandKey.startsWith('bun run ')
  ) {
    const scriptToken = baseCommandKey.split(' ')[2] ?? '';
    const script = scriptToken.split(':')[0] ?? scriptToken;
    if (T4_DEV_SCRIPTS.has(script)) return 'T4_daemon_wait';
    if (script.includes('build') || script.includes('test') || script.includes('release') || script === 'sf') {
      return 'T3_build_test';
    }
    if (script.includes('typecheck') || script.includes('lint') || script.includes('check')) {
      return 'T2_script_net';
    }
  }
  if (bin === 'next' && tokens[1] === 'dev') return 'T4_daemon_wait';

  if (bin === 'npx' || bin === 'pnpx' || bin === 'bunx') {
    const args = collectPositionalArgs(tokens, 1);
    const sub = args[0]?.toLowerCase();
    const secondArg = args[1]?.toLowerCase();
    if (T3_COMMANDS.has(baseCommandKey)) return 'T3_build_test';
    if (T2_COMMANDS.has(baseCommandKey)) return 'T2_script_net';
    if (secondArg !== undefined && !secondArg.includes('/') && GENERIC_BUILD_VERBS.has(secondArg)) {
      return 'T3_build_test';
    }
    if (sub !== undefined && T3_COMMANDS.has(sub)) return 'T3_build_test';
    if (sub !== undefined && T2_COMMANDS.has(sub)) return 'T2_script_net';
  }

  // Exact key matches
  if (T3_COMMANDS.has(baseCommandKey) || T3_COMMANDS.has(bin)) return 'T3_build_test';
  if (T2_COMMANDS.has(baseCommandKey) || T2_COMMANDS.has(bin)) return 'T2_script_net';
  if (T1_COMMANDS.has(baseCommandKey) || T1_COMMANDS.has(bin)) return 'T1_search';
  if (T0_COMMANDS.has(baseCommandKey) || T0_COMMANDS.has(bin)) return 'T0_instant';

  // Local script files like `./macos/scripts/build-app.sh`
  if (bin.endsWith('.sh') || bin.endsWith('.py') || bin.endsWith('.mjs') || bin.endsWith('.ts')) {
    if (bin.includes('build') || bin.includes('release') || bin.includes('test')) {
      return 'T3_build_test';
    }
    return 'T2_script_net';
  }

  // Generic unknown CLI build verbs (e.g. `mrn build`, `custom-cli compile`)
  const firstPos = collectPositionalArgs(tokens, 1)[0]?.toLowerCase();
  if (firstPos !== undefined && GENERIC_CLI_BUILD_VERBS.has(firstPos)) {
    return 'T3_build_test';
  }

  // Conservative default: T2_script_net (60s)
  return 'T2_script_net';
}

function parseAllSegments(
  rawCommand: string,
  depth = 0,
  outerHadTimeout = false,
): ParsedSegment[] {
  const pieces = splitShellSegments(rawCommand);
  const parsed: ParsedSegment[] = [];
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i]!;
    const nextPiece = pieces[i + 1];
    const nextIsHead =
      piece.toPipe &&
      nextPiece !== undefined &&
      /^(?:head|tail)\b/u.test(nextPiece.text.trim());
    const seg = classifySegment(piece.text, piece.fromPipe, nextIsHead, outerHadTimeout);
    if (seg === undefined) {
      continue;
    }
    // Unwrap `bash/sh/zsh -c "<inner>"` before tiering & anti-pattern analysis so
    // `bash -c "mvn clean test"` inherits the real Maven tier instead of T0_instant.
    if (
      depth < 4 &&
      (seg.bin === 'bash' || seg.bin === 'sh' || seg.bin === 'zsh')
    ) {
      const innerCmd = extractShellInlineCommand(seg.tokens);
      if (innerCmd !== undefined) {
        const innerSegments = parseAllSegments(
          innerCmd,
          depth + 1,
          seg.hadTimeoutWrapper === true,
        );
        if (innerSegments.length > 0) {
          parsed.push(...innerSegments);
          continue;
        }
      }
    }
    parsed.push(seg);
  }
  return parsed;
}

/**
 * Validates whether a normalized command baseline key represents a real executable command
 * rather than dirty shell comment/syntax/heredoc-body tokens.
 */
export function isValidCommandBaselineKey(key: string): boolean {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (!/^[a-z0-9._:@/-]+(?:\s+[a-z0-9._:@/-]+)*$/u.test(trimmed)) {
    return false;
  }
  const firstToken = trimmed.split(/\s+/u)[0]!;
  if (firstToken.startsWith('#') || NON_COMMAND_TOKENS.has(firstToken)) {
    return false;
  }
  return /[a-z]/u.test(firstToken);
}

/**
 * Extracts normalized primary & optional family baseline keys plus human-readable displayLabel.
 */
export function extractCommandBaselineKeys(rawCommand: string): CommandBaselineKeys {
  const segments = parseAllSegments(rawCommand);
  const primary = pickPrimarySegment(segments);
  if (primary === undefined) {
    return { primaryKey: 'shell', displayLabel: 'shell' };
  }
  return {
    primaryKey: primary.commandKey,
    ...(primary.familyKey === undefined ? {} : { familyKey: primary.familyKey }),
    displayLabel: primary.displayLabel,
  };
}

/**
 * Extracts the primary normalized command key for SLO lookup & Trace DB baseline aggregation.
 * Picks the slowest-tier meaningful segment (ignoring trivial `cd`, `echo`, `head` sinks).
 */
export function extractCommandKey(rawCommand: string): string {
  return extractCommandBaselineKeys(rawCommand).primaryKey;
}

function pickPrimarySegment(segments: readonly ParsedSegment[]): ParsedSegment | undefined {
  if (segments.length === 0) return undefined;
  const meaningful = segments.filter((seg) => !seg.isSetupOrSink);
  const pool = meaningful.length > 0 ? meaningful : segments;
  let best = pool[0]!;
  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i]!;
    const candidateRank = TIER_SPECS[candidate.tier].rank;
    const bestRank = TIER_SPECS[best.tier].rank;
    if (
      candidateRank > bestRank ||
      (candidateRank === bestRank && best.receivesPipeInput && !candidate.receivesPipeInput)
    ) {
      best = candidate;
    }
  }
  return best;
}

// ============================================================================
// Anti-pattern detection
// ============================================================================

function hasRecursiveFlag(bin: string, tokens: readonly string[]): boolean {
  if (bin !== 'grep' && bin !== 'egrep' && bin !== 'fgrep') return false;
  return tokens.slice(1).some((tok) => {
    if (tok === '--recursive' || tok === '--dereference-recursive') return true;
    return /^-[a-zA-Z]*[rR][a-zA-Z]*$/u.test(tok);
  });
}

function isRecursiveGrep(seg: ParsedSegment): boolean {
  return hasRecursiveFlag(seg.bin, seg.tokens);
}

function hasGrepExclude(seg: ParsedSegment): boolean {
  return seg.tokens.some(
    (tok) => tok === '--exclude-dir' || tok.startsWith('--exclude-dir='),
  );
}

const FIND_PRUNE_DIR_RE = /(?:^|\/|\*)(?:node_modules|\.git|dist)(?:$|\/|\*)/u;

function hasFindPruneOrExclude(seg: ParsedSegment): boolean {
  const tokens = seg.tokens;
  let negatedNext = false;
  const negatedParenStack: boolean[] = [];

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '-prune' || tok === '-maxdepth') {
      return true;
    }
    if (tok === '-not' || tok === '!') {
      negatedNext = true;
      continue;
    }
    if (tok === '(') {
      negatedParenStack.push(negatedNext);
      negatedNext = false;
      continue;
    }
    if (tok === ')') {
      negatedParenStack.pop();
      negatedNext = false;
      continue;
    }
    const isNegated =
      negatedNext || negatedParenStack.some((flag) => flag);
    if (
      tok === '-path' ||
      tok === '-ipath' ||
      tok === '-wholename' ||
      tok === '-iwholename' ||
      tok === '-name' ||
      tok === '-iname'
    ) {
      const pattern = tokens[i + 1];
      if (isNegated && pattern !== undefined && FIND_PRUNE_DIR_RE.test(pattern)) {
        return true;
      }
      i += 1;
      negatedNext = false;
      continue;
    }
    if (tok === '-o' || tok === '-or' || tok === '-a' || tok === '-and') {
      negatedNext = false;
      continue;
    }
    negatedNext = false;
  }
  return false;
}

function isRecursiveLs(seg: ParsedSegment): boolean {
  if (seg.bin !== 'ls') return false;
  return seg.tokens.slice(1).some((tok) => tok === '--recursive' || /^-[a-zA-Z]*R[a-zA-Z]*$/u.test(tok));
}

function normalizePathSlashes(pathStr: string): string {
  const trimmed = pathStr.trim().replace(/\/+$/u, '');
  return trimmed.length === 0 && pathStr.trim().startsWith('/') ? '/' : trimmed;
}

function isLikelyFileWithExtension(pathStr: string): boolean {
  const base = pathStr.slice(pathStr.lastIndexOf('/') + 1);
  return /\.[a-zA-Z0-9]{1,8}$/u.test(base) && !base.startsWith('.');
}

function isBroadDirectoryPath(target: string, cwd: string | undefined): boolean {
  const norm = normalizePathSlashes(target);
  if (norm.length === 0) return false;
  if (isLikelyFileWithExtension(norm)) return false;

  // Explicit root / home / multi-repo parent roots (NOT narrow sibling paths like `../other-repo/src`)
  if (
    norm === '/' ||
    norm === '~' ||
    norm === '$HOME' ||
    norm === '${HOME}' ||
    norm === '..' ||
    /^(?:\.\.\/)+\.\.$/u.test(norm) ||
    /^\/Users(?:\/[^/]+)?$/u.test(norm) ||
    /^\/Users\/[^/]+\/(?:work|projects?|workspace|code|dev|Documents|Desktop|Library)$/iu.test(norm) ||
    /^\/(?:usr|var|opt|etc|tmp|Applications|System)$/u.test(norm)
  ) {
    return true;
  }

  if (cwd !== undefined && cwd.trim().length > 0 && norm.startsWith('/')) {
    const normCwd = normalizePathSlashes(cwd);
    // Strict ancestor of cwd (e.g., cwd=/Users/a/work/app, target=/Users/a/work)
    if (normCwd.startsWith(`${norm}/`)) {
      return true;
    }
  }

  return false;
}

function extractGrepPathArgs(seg: ParsedSegment): string[] {
  const args = seg.tokens.slice(1);
  const positional: string[] = [];
  let skipNext = false;
  let hasExplicitPatternFlag = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (tok === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (tok === '-e' || tok === '-f' || tok === '--regexp' || tok === '--file') {
      hasExplicitPatternFlag = true;
      skipNext = true;
      continue;
    }
    if (tok.startsWith('-e') && tok.length > 2) {
      hasExplicitPatternFlag = true;
      continue;
    }
    if (
      tok === '-m' ||
      tok === '-A' ||
      tok === '-B' ||
      tok === '-C' ||
      tok === '--include' ||
      tok === '--exclude' ||
      tok === '--exclude-dir' ||
      tok === '--max-count'
    ) {
      skipNext = true;
      continue;
    }
    if (tok.startsWith('-')) continue;
    positional.push(tok);
  }

  // Without -e/-f, the first positional arg is the pattern; remaining args are paths.
  return hasExplicitPatternFlag ? positional : positional.slice(1);
}

function extractRgPathArgs(seg: ParsedSegment): string[] {
  const args = seg.tokens.slice(1);
  const positional: string[] = [];
  let skipNext = false;
  let hasExplicitPatternFlag = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (tok === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (tok === '-e' || tok === '-f' || tok === '--regexp' || tok === '--file') {
      hasExplicitPatternFlag = true;
      skipNext = true;
      continue;
    }
    if (tok.startsWith('-e') && tok.length > 2) {
      hasExplicitPatternFlag = true;
      continue;
    }
    if (
      tok === '-g' ||
      tok === '--glob' ||
      tok === '--iglob' ||
      tok === '-t' ||
      tok === '--type' ||
      tok === '-T' ||
      tok === '--type-not' ||
      tok === '-m' ||
      tok === '--max-count' ||
      tok === '-A' ||
      tok === '-B' ||
      tok === '-C' ||
      tok === '-j' ||
      tok === '--threads' ||
      tok === '-M' ||
      tok === '--max-columns' ||
      tok === '--max-filesize'
    ) {
      skipNext = true;
      continue;
    }
    if (tok.startsWith('-')) continue;
    positional.push(tok);
  }

  return hasExplicitPatternFlag ? positional : positional.slice(1);
}

function hasRgUnrestrictedFlag(seg: ParsedSegment): boolean {
  if (seg.bin !== 'rg') return false;
  return seg.tokens.slice(1).some(
    (tok) =>
      tok === '--no-ignore' ||
      tok === '--no-ignore-vcs' ||
      tok === '--unrestricted' ||
      /^-[a-zA-Z]*u[a-zA-Z]*$/u.test(tok),
  );
}

const STDIN_REPL_BINS = new Set([
  'python',
  'python3',
  'node',
  'sqlite3',
  'sh',
  'bash',
  'zsh',
]);

function hasInterpreterStdinBlocker(seg: ParsedSegment): boolean {
  if (!STDIN_REPL_BINS.has(seg.bin)) return false;
  if (seg.receivesPipeInput || seg.raw.includes('<')) return false;

  const isPython = seg.bin === 'python' || seg.bin === 'python3';
  const isNode = seg.bin === 'node';
  const isShell = seg.bin === 'sh' || seg.bin === 'bash' || seg.bin === 'zsh';
  const isSqlite = seg.bin === 'sqlite3';

  const positional: string[] = [];
  for (let i = 1; i < seg.tokens.length; i += 1) {
    const tok = seg.tokens[i]!;
    if (tok === '--') {
      positional.push(...seg.tokens.slice(i + 1));
      break;
    }
    if (
      tok === '-V' ||
      tok === '--version' ||
      tok === '-VV' ||
      tok === '-h' ||
      tok === '--help' ||
      (isNode && tok === '-v') ||
      (isSqlite && (tok === '-version' || tok === '-help' || tok === '--help'))
    ) {
      return false;
    }
    if (isPython && (tok === '-c' || tok.startsWith('-c') || tok === '-m' || tok.startsWith('-m'))) {
      return false;
    }
    if (
      isNode &&
      (tok === '-e' ||
        tok === '--eval' ||
        tok.startsWith('--eval=') ||
        (tok.startsWith('-e') && tok.length > 2) ||
        tok === '-p' ||
        tok === '--print' ||
        tok.startsWith('--print=') ||
        (tok.startsWith('-p') && tok.length > 2))
    ) {
      return false;
    }
    if (isShell && (tok === '-c' || tok === '-s' || /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(tok))) {
      return false;
    }
    if (isSqlite && (tok === '-cmd' || tok === '-init')) {
      i += 1;
      continue;
    }
    if (
      (isPython && (tok === '-W' || tok === '-X' || tok === '--check-hash-based-pycs')) ||
      (isNode &&
        (tok === '-r' ||
          tok === '--require' ||
          tok === '--import' ||
          tok === '--loader' ||
          tok === '--env-file' ||
          tok === '--conditions' ||
          tok === '-C')) ||
      (isShell && /^[-+][a-zA-Z]*o$/u.test(tok))
    ) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    positional.push(tok);
  }

  return positional.length === 0;
}

function extractFindRoots(seg: ParsedSegment): string[] {
  const roots: string[] = [];
  for (let i = 1; i < seg.tokens.length; i += 1) {
    const tok = seg.tokens[i]!;
    if (tok.startsWith('-') || tok === '(' || tok === '!') break;
    roots.push(tok);
  }
  return roots;
}

interface AntiPatternFindings {
  readonly codes: CommandAntiPatternCode[];
  readonly timeoutCapMs?: number;
  readonly reasonSummary?: string;
  readonly targetedFixHint?: string;
}

function detectAntiPatterns(
  segments: readonly ParsedSegment[],
  cwd: string | undefined,
  primarySegment?: ParsedSegment,
): AntiPatternFindings {
  const codes: CommandAntiPatternCode[] = [];
  let timeoutCapMs: number | undefined;
  let reasonSummary: string | undefined;
  let targetedFixHint: string | undefined;

  const cap = (ms: number): void => {
    timeoutCapMs = timeoutCapMs === undefined ? ms : Math.min(timeoutCapMs, ms);
  };
  const addCode = (code: CommandAntiPatternCode): void => {
    if (!codes.includes(code)) codes.push(code);
  };

  const orderedSegments =
    primarySegment !== undefined && segments.includes(primarySegment)
      ? [primarySegment, ...segments.filter((s) => s !== primarySegment)]
      : segments;

  for (const seg of orderedSegments) {
    // 1. Recursive grep checks (skip downstream pipe grep when primary command is `find`)
    if (isRecursiveGrep(seg) && !(primarySegment?.bin === 'find' && seg.receivesPipeInput)) {
      const paths = extractGrepPathArgs(seg);
      const broadTarget = paths.find((p) => isBroadDirectoryPath(p, cwd));
      const excluded = hasGrepExclude(seg);

      if (broadTarget !== undefined && !excluded) {
        addCode('broad_dir_unexcluded_scan');
        cap(18_000);
        reasonSummary ??= `疑似无排除扫描项目外大目录 ${clipDisplayPath(broadTarget)}`;
        targetedFixHint ??=
          '请改用 rg（自动忽略 .gitignore）或限定到当前项目子目录，并排除 node_modules/.git/dist';
      } else if (!excluded) {
        addCode('unexcluded_recursive_grep');
        cap(25_000);
        reasonSummary ??= '递归 grep 未排除 node_modules/.git/dist 等大目录';
        targetedFixHint ??=
          '请改用 rg 或为 grep 加上 --exclude-dir={node_modules,.git,dist} 后缩小范围重试';
      }

      if (seg.pipedToHead && !excluded) {
        addCode('pipe_head_full_scan');
        cap(20_000);
        if (broadTarget === undefined) {
          reasonSummary ??= 'grep | head 在凑够行数前会持续全量扫盘';
        }
      }
    }

    // 2. Broad unexcluded `find` or `ls -R`
    if (seg.bin === 'find' && !hasFindPruneOrExclude(seg)) {
      const roots = extractFindRoots(seg);
      const broadRoot = roots.find((r) => isBroadDirectoryPath(r, cwd));
      if (broadRoot !== undefined) {
        addCode('broad_dir_unexcluded_scan');
        cap(20_000);
        reasonSummary ??= `find 正在无限制遍历大目录 ${clipDisplayPath(broadRoot)}`;
        targetedFixHint ??= '请限定 find 的子目录并加上 -maxdepth 或排除 node_modules/.git';
      } else {
        const targetsCurrentDir =
          roots.length === 0 || roots.some((r) => r === '.' || r === './');
        if (seg.pipedToHead && targetsCurrentDir) {
          addCode('pipe_head_full_scan');
          cap(22_000);
          reasonSummary ??= 'find | head 在凑够行数前会持续全量扫盘';
          targetedFixHint ??= '请限定 find 的子目录并加上 -maxdepth 或排除 node_modules/.git';
        } else if (targetsCurrentDir) {
          addCode('broad_dir_unexcluded_scan');
          cap(25_000);
          reasonSummary ??= 'find 递归扫描未排除 node_modules/.git/dist 等大目录';
          targetedFixHint ??= '请限定 find 的子目录并加上 -maxdepth 或排除 node_modules/.git';
        }
      }
    }

    if (hasRgUnrestrictedFlag(seg) && !seg.receivesPipeInput) {
      const rgPaths = extractRgPathArgs(seg);
      const broadOrCurrent =
        rgPaths.length === 0 ||
        rgPaths.some((p) => p === '.' || p === './' || isBroadDirectoryPath(p, cwd));
      if (broadOrCurrent) {
        addCode('broad_dir_unexcluded_scan');
        cap(25_000);
        reasonSummary ??= 'rg 开启 -u/--no-ignore 后会全量扫描 node_modules 等被忽略目录';
        targetedFixHint ??= '请去掉 -u/--no-ignore 并限定具体子目录后重试';
      }
    }

    if (isRecursiveLs(seg)) {
      const paths = seg.tokens.slice(1).filter((t) => !t.startsWith('-'));
      const broadRoot = paths.find((r) => isBroadDirectoryPath(r, cwd));
      if (broadRoot !== undefined) {
        addCode('broad_dir_unexcluded_scan');
        cap(15_000);
        reasonSummary ??= `ls -R 正在递归遍历大目录 ${clipDisplayPath(broadRoot)}`;
        targetedFixHint ??= '请改用限定层级的目录列举（如 ls 单个子目录或 find -maxdepth 2）';
      }
    }

    // 3. curl without timeout (outer `timeout`/`gtimeout` wrapper satisfies this)
    if (seg.bin === 'curl' && seg.hadTimeoutWrapper !== true) {
      const hasTimeout = seg.tokens.some(
        (t) =>
          t === '-m' ||
          t === '--max-time' ||
          t === '--connect-timeout' ||
          t.startsWith('--max-time=') ||
          t.startsWith('--connect-timeout='),
      );
      if (!hasTimeout) {
        addCode('curl_without_timeout');
        cap(35_000);
        reasonSummary ??= 'curl 未设置 --max-time 超时参数，可能在死等远端响应';
        targetedFixHint ??= '请给 curl 加上 --connect-timeout 5 --max-time 15 超时参数后重试';
      }
    }

    // 4. Interactive remote commands (ssh/scp/sftp without BatchMode; outer timeout bounds hang)
    if (
      (seg.bin === 'ssh' || seg.bin === 'scp' || seg.bin === 'sftp') &&
      seg.hadTimeoutWrapper !== true
    ) {
      if (!seg.raw.includes('BatchMode=yes')) {
        addCode('interactive_remote_cmd');
        cap(30_000);
        reasonSummary ??= `${seg.bin} 未开启 BatchMode=yes，可能在阻塞等待密码或 host key 确认`;
        targetedFixHint ??= `请加上 -o BatchMode=yes -o ConnectTimeout=10 避免交互阻塞`;
      }
    }

    // 5. Bare stdin-waiting commands at head of pipeline with no file arg and no input redirect
    if (
      !seg.receivesPipeInput &&
      !seg.raw.includes('<') &&
      (seg.bin === 'cat' || (seg.bin === 'grep' && !isRecursiveGrep(seg)))
    ) {
      const pathArgs =
        seg.bin === 'grep'
          ? extractGrepPathArgs(seg)
          : seg.tokens.slice(1).filter((t) => !t.startsWith('-'));
      if (pathArgs.length === 0) {
        addCode('missing_input_stdin_wait');
        cap(12_000);
        reasonSummary ??= `${seg.bin} 缺少输入文件参数，疑似在阻塞等待 stdin`;
        targetedFixHint ??= `请为 ${seg.bin} 显式传入目标文件路径或输入重定向`;
      }
    }

    // 6. Bare interactive REPL interpreters (python/python3/node/sqlite3/sh/bash) without script or -c/-e/-m
    if (hasInterpreterStdinBlocker(seg)) {
      addCode('missing_input_stdin_wait');
      cap(12_000);
      reasonSummary ??= `${seg.bin} 缺少脚本或输入参数，疑似进入交互 REPL 阻塞等待 stdin`;
      targetedFixHint ??= `请为 ${seg.bin} 显式传入脚本路径、-c/-e 参数或输入重定向`;
    }
  }

  return {
    codes,
    ...(timeoutCapMs === undefined ? {} : { timeoutCapMs }),
    ...(reasonSummary === undefined ? {} : { reasonSummary }),
    ...(targetedFixHint === undefined ? {} : { targetedFixHint }),
  };
}

function clipDisplayPath(pathStr: string): string {
  return pathStr.length <= 42 ? pathStr : `…${pathStr.slice(-40)}`;
}

// ============================================================================
// Pure project-scoping & baseline reliability helpers
// ============================================================================

export function normalizeCommandCwdKey(cwd?: string): string | undefined {
  if (cwd === undefined) return undefined;
  let normalized = cwd.trim().replace(/\\/gu, '/');
  if (normalized.length === 0) return undefined;
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/u, '');
    if (normalized.length === 0) {
      normalized = '/';
    }
  }
  return normalized;
}

export function normalizeCommandProjectKey(cwdOrProjectKey?: string): string | undefined {
  const normalized = normalizeCommandCwdKey(cwdOrProjectKey);
  if (normalized === undefined) return undefined;
  if (!normalized.includes('/')) {
    return normalized.toLowerCase();
  }
  const parts = normalized.split('/').filter((part) => part.length > 0);
  const last = parts[parts.length - 1];
  return last === undefined || last.length === 0 ? undefined : last.toLowerCase();
}

export function makeScopedCommandBaselineKey(
  projectScope: string,
  commandKey: string,
): string {
  return `${projectScope}::${commandKey}`;
}

export function computeBaselineReliability(stats: CommandBaselineStats): {
  readonly dispersionRatio: number;
  readonly isReliableForDisplay: boolean;
} {
  const dispersionRatio =
    stats.dispersionRatio ?? stats.p95Ms / Math.max(500, stats.p50Ms);
  const isReliableForDisplay =
    stats.isReliableForDisplay ??
    (stats.sampleCount >= MIN_BASELINE_SAMPLES &&
      dispersionRatio <= 3.5 &&
      (stats.maxMs === undefined || stats.maxMs <= stats.p95Ms * 2.2));
  return { dispersionRatio, isReliableForDisplay };
}

// ============================================================================
// Public SLO evaluation & stalled diagnosis builder
// ============================================================================

export function evaluateCommandSlo(
  rawCommand: string,
  cwd: string | undefined,
  baselines?: ReadonlyMap<string, CommandBaselineStats>,
): CommandSloEvaluation {
  const segments = parseAllSegments(rawCommand);
  const primary = pickPrimarySegment(segments);
  const commandKey = primary?.commandKey ?? 'shell';
  const displayLabel = primary?.displayLabel ?? 'shell';
  const tier: CommandBudgetTier = primary?.tier ?? 'T2_script_net';
  const spec = TIER_SPECS[tier];

  if (spec.exempt === true) {
    return {
      commandKey,
      tier,
      exempt: true,
      baseBudgetMs: 0,
      effectiveTimeoutMs: Number.POSITIVE_INFINITY,
      displayLabel,
      hazardClass: 'H0_clean',
      allowCpuRunningExtension: true,
      allowPassiveNetworkWait: true,
      antiPatterns: [],
    };
  }

  const normCwd = normalizeCommandCwdKey(cwd);
  const normProjectKey = normalizeCommandProjectKey(cwd);
  const scopedCandidate =
    (normCwd !== undefined
      ? baselines?.get(makeScopedCommandBaselineKey(normCwd, commandKey))
      : undefined) ??
    (normProjectKey !== undefined
      ? baselines?.get(makeScopedCommandBaselineKey(normProjectKey, commandKey))
      : undefined);

  const reliability =
    scopedCandidate !== undefined ? computeBaselineReliability(scopedCandidate) : undefined;
  const reliableBaseline =
    scopedCandidate !== undefined && reliability?.isReliableForDisplay === true
      ? scopedCandidate
      : undefined;

  let effectiveTimeoutMs = spec.baseMs;
  if (reliableBaseline !== undefined && reliableBaseline.p95Ms > 0) {
    const adaptive = Math.max(spec.baseMs, Math.round(reliableBaseline.p95Ms * 3));
    effectiveTimeoutMs = Math.min(spec.maxMs, Math.max(spec.minMs, adaptive));
  } else if (scopedCandidate !== undefined && scopedCandidate.sampleCount > 0) {
    const tailMs = scopedCandidate.maxMs ?? scopedCandidate.p95Ms;
    if (tailMs > 0) {
      effectiveTimeoutMs = Math.min(
        spec.maxMs,
        Math.max(spec.baseMs, Math.round(tailMs * 1.25)),
      );
    }
  }

  const findings = detectAntiPatterns(segments, cwd, primary);
  if (findings.timeoutCapMs !== undefined) {
    effectiveTimeoutMs = Math.min(effectiveTimeoutMs, findings.timeoutCapMs);
  }

  const hasH1 = findings.codes.some(
    (c) =>
      c === 'unexcluded_recursive_grep' ||
      c === 'broad_dir_unexcluded_scan' ||
      c === 'pipe_head_full_scan',
  );
  const hasH2NonNetwork = findings.codes.some(
    (c) => c === 'missing_input_stdin_wait' || c === 'interactive_remote_cmd',
  );
  const hasH2Curl = findings.codes.includes('curl_without_timeout');
  const hasH2 = hasH2NonNetwork || hasH2Curl;

  let hazardClass: CommandHazardClass = 'H0_clean';
  let allowCpuRunningExtension = true;
  let allowPassiveNetworkWait = tier === 'T2_script_net' || tier === 'T3_build_test';
  let hardCeilingMs: number;

  if (hasH1) {
    hazardClass = 'H1_unbounded_scan';
    allowCpuRunningExtension = false;
    allowPassiveNetworkWait = false;
    hardCeilingMs = effectiveTimeoutMs;
  } else if (hasH2) {
    hazardClass = 'H2_blocking_hang';
    allowCpuRunningExtension = false;
    allowPassiveNetworkWait = !hasH2NonNetwork && hasH2Curl;
    hardCeilingMs =
      !hasH2NonNetwork && hasH2Curl
        ? Math.min(60_000, effectiveTimeoutMs * 2)
        : effectiveTimeoutMs;
  } else {
    hazardClass = 'H0_clean';
    allowCpuRunningExtension = true;
    allowPassiveNetworkWait = tier === 'T2_script_net' || tier === 'T3_build_test';
    if (tier === 'T0_instant') {
      hardCeilingMs = 45_000;
    } else if (tier === 'T1_search') {
      hardCeilingMs = 75_000;
    } else if (tier === 'T2_script_net') {
      hardCeilingMs = Math.max(240_000, effectiveTimeoutMs * 3);
    } else {
      hardCeilingMs = Math.max(480_000, effectiveTimeoutMs * 2);
    }
  }

  return {
    commandKey,
    tier,
    exempt: false,
    baseBudgetMs: spec.baseMs,
    ...(reliableBaseline === undefined ? {} : { historicalP95Ms: reliableBaseline.p95Ms }),
    ...(reliableBaseline === undefined ? {} : { exactBaselineP95Ms: reliableBaseline.p95Ms }),
    effectiveTimeoutMs,
    hardCeilingMs,
    displayLabel,
    hazardClass,
    allowCpuRunningExtension,
    allowPassiveNetworkWait,
    antiPatterns: findings.codes,
    ...(findings.reasonSummary === undefined ? {} : { reasonSummary: findings.reasonSummary }),
    ...(findings.targetedFixHint === undefined ? {} : { targetedFixHint: findings.targetedFixHint }),
  };
}

export function formatCompactDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min}m` : `${min}m ${rem}s`;
}

export interface StalledDiagnosisInput {
  readonly command: string;
  readonly evaluation: CommandSloEvaluation;
  readonly elapsedMs: number;
  readonly probe?: ProcessProbeResult;
  readonly workerRoleTitle?: string;
  readonly toolName?: string;
  readonly agentType?: string;
  readonly isSubagent?: boolean;
  readonly isHeadlessExternalTask?: boolean;
  readonly sensitivity?: CommandStallSensitivity;
  readonly consecutiveStagnantProbes?: number;
  readonly consecutiveHighCpuStagnantProbes?: number;
}

const BOUNDED_TIMEOUT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'mcp_agy-fast_fast_run_checks',
  'mcp_agy_fast_fast_run_checks',
  'fast_run_checks',
  'run_checks',
]);

/** 识别自带硬超时熔断的托管工具（大小写不敏感）。 */
export function isBoundedTimeoutTool(toolName: string | undefined): boolean {
  if (toolName === undefined) {
    return false;
  }
  const normalized = toolName.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  return BOUNDED_TIMEOUT_TOOL_NAMES.has(normalized) || normalized.endsWith('_run_checks');
}

export interface CommandLivenessSeverityInput {
  readonly slo: CommandSloEvaluation;
  readonly elapsedMs: number;
  readonly probe?: ProcessProbeResult;
  readonly sensitivity?: CommandStallSensitivity;
  readonly consecutiveStagnantProbes?: number;
  readonly consecutiveHighCpuStagnantProbes?: number;
  readonly hostAgentType?: string;
  readonly hasActiveSubagents?: boolean;
  readonly isSubagent?: boolean;
}

function hasH1AntiPattern(slo: CommandSloEvaluation): boolean {
  return slo.antiPatterns.some(
    (c) =>
      c === 'broad_dir_unexcluded_scan' ||
      c === 'unexcluded_recursive_grep' ||
      c === 'pipe_head_full_scan',
  );
}

function hasH2BlockingAntiPattern(slo: CommandSloEvaluation): boolean {
  return slo.antiPatterns.some(
    (c) => c === 'missing_input_stdin_wait' || c === 'interactive_remote_cmd',
  );
}

/**
 * Pure 4-state liveness classifier separating latency variance from objective OS stalls.
 * Historical baseline overrun alone NEVER escalates to amber or red.
 */
export function evaluateCommandLivenessSeverity(
  input: CommandLivenessSeverityInput,
): CommandLivenessSeverity {
  const {
    slo,
    elapsedMs,
    probe,
    sensitivity = 'strict_deadlock_only',
    consecutiveHighCpuStagnantProbes,
  } = input;

  if (sensitivity === 'off' || slo.exempt) {
    return 'healthy';
  }

  // Objective OS stopped / zombie state is always hard_stuck_red.
  if (probe?.blockingKind === 'stopped_or_zombie') {
    return 'hard_stuck_red';
  }

  const isTimerTickDeadlockPastCeiling =
    probe?.verdict === 'running' &&
    probe.cpuPercent !== undefined &&
    probe.cpuPercent <= 1.0 &&
    probe.pidChurn === false &&
    (probe.stdoutBytesDelta ?? 0) === 0 &&
    elapsedMs >= (slo.hardCeilingMs ?? Math.max(480_000, slo.effectiveTimeoutMs * 2));

  // Multi-core compute & observable progress are always immune to stall escalation.
  if (
    probe?.verdict === 'multi_core_active' ||
    (probe?.totalSubtreeCpuPercent ?? 0) >= 125 ||
    (probe?.activeWorkersCount ?? 0) >= 2 ||
    probe?.verdict === 'active_build_tree' ||
    (probe?.verdict === 'running' && !isTimerTickDeadlockPastCeiling) ||
    probe?.pidChurn === true ||
    (probe?.stdoutBytesDelta ?? 0) > 0
  ) {
    return 'healthy';
  }

  if (isTimerTickDeadlockPastCeiling) {
    return 'hard_stuck_red';
  }

  const hasH1 = hasH1AntiPattern(slo);
  const hasH2 = hasH2BlockingAntiPattern(slo);
  const cpuPct = probe?.cpuPercent ?? 0;

  // Hard Red #2: stdin / TTY prompt wait (or static H2 with 0% CPU wait)
  if (
    probe?.blockingKind === 'stdin_or_tty' ||
    (hasH2 && probe?.verdict === 'waiting_io_or_input' && cpuPct <= 1.5)
  ) {
    return 'hard_stuck_red';
  }

  // Hard Red #3: broken / half-closed TCP socket
  if (probe?.blockingKind === 'network_syn_or_halfclose' && elapsedMs >= 45_000) {
    return 'hard_stuck_red';
  }

  // Hard Red #4: zero-progress disk/sleep coma (NOT passive network_established)
  const isZeroProgressComa =
    probe?.verdict === 'waiting_io_or_input' &&
    (probe.blockingKind === 'disk_or_sleep' || probe.blockingKind === undefined) &&
    cpuPct <= 1.5 &&
    (probe.cpuTimeDeltaMs ?? 0) === 0 &&
    (probe.stdoutBytesDelta ?? 0) === 0;
  if (isZeroProgressComa) {
    const tierFloorMs =
      slo.tier === 'T0_instant' || slo.tier === 'T1_search'
        ? 120_000
        : slo.tier === 'T2_script_net'
          ? 240_000
          : 360_000;
    const floorMs =
      hasH1 || hasH2 || slo.antiPatterns.length > 0
        ? Math.min(tierFloorMs, slo.effectiveTimeoutMs)
        : tierFloorMs;
    if (elapsedMs >= floorMs) {
      return 'hard_stuck_red';
    }
  }

  // Hard Red #5: explicit H1 anti-pattern pinned on a single core
  const isSingleCoreHighCpu =
    probe?.verdict === 'single_core_high_cpu' ||
    (probe?.verdict === 'cpu_spin_runaway' &&
      (probe.totalSubtreeCpuPercent ?? probe.cpuPercent ?? 0) <= 125);
  if (
    hasH1 &&
    isSingleCoreHighCpu &&
    (probe?.cpuPercent ?? 100) <= 120 &&
    elapsedMs >= 45_000
  ) {
    return 'hard_stuck_red';
  }

  // Hard Red #6: explicit static H1/H2 hazard when process cannot be inspected (container/sandbox/no probe)
  if (
    (probe === undefined || probe.verdict === 'not_found') &&
    (hasH1 || hasH2) &&
    elapsedMs >= slo.effectiveTimeoutMs
  ) {
    return 'hard_stuck_red';
  }

  // Amber #1: sustained single-core high CPU with zero progress (balanced mode only)
  if (isSingleCoreHighCpu) {
    const singleCoreFloorMs =
      slo.tier === 'T0_instant' || slo.tier === 'T1_search' ? 120_000 : 300_000;
    if (
      sensitivity === 'balanced' &&
      (probe?.stdoutBytesDelta ?? 0) === 0 &&
      (consecutiveHighCpuStagnantProbes ?? 4) >= 4 &&
      elapsedMs >= singleCoreFloorMs
    ) {
      return 'suspect_amber';
    }
    return 'healthy';
  }

  // Amber #2: passive network_established wait at ~0% CPU for a very long time
  if (
    probe?.verdict === 'waiting_io_or_input' &&
    probe.blockingKind === 'network_established' &&
    cpuPct <= 1.5 &&
    (probe.stdoutBytesDelta ?? 0) === 0
  ) {
    const passiveThresholdMs = Math.max(240_000, slo.baseBudgetMs * 3);
    const hardCeilingMs = slo.hardCeilingMs ?? passiveThresholdMs;
    if (sensitivity === 'balanced' && elapsedMs >= passiveThresholdMs) {
      return 'suspect_amber';
    }
    if (sensitivity === 'strict_deadlock_only' && elapsedMs >= hardCeilingMs) {
      return 'suspect_amber';
    }
  }

  // State 1: pure historical baseline overrun (never amber or red)
  if (
    slo.exactBaselineP95Ms !== undefined &&
    elapsedMs >= Math.max(90_000, slo.exactBaselineP95Ms * 3)
  ) {
    return 'baseline_slow_info';
  }

  return 'healthy';
}

export interface StalledActionabilityInput {
  readonly toolName?: string;
  readonly evaluation: CommandSloEvaluation;
  readonly elapsedMs: number;
  readonly probe?: ProcessProbeResult;
  readonly sensitivity?: CommandStallSensitivity;
  readonly consecutiveStagnantProbes?: number;
  readonly consecutiveHighCpuStagnantProbes?: number;
  readonly hostAgentType?: string;
  readonly isSubagent?: boolean;
}

/** 将卡住命令分流为「暂无需介入」或「必须介入」。 */
export function classifyStalledActionability(
  input: StalledActionabilityInput,
): StalledActionability {
  const severity = evaluateCommandLivenessSeverity({
    slo: input.evaluation,
    elapsedMs: input.elapsedMs,
    probe: input.probe,
    sensitivity: input.sensitivity,
    consecutiveStagnantProbes: input.consecutiveStagnantProbes,
    consecutiveHighCpuStagnantProbes: input.consecutiveHighCpuStagnantProbes,
    hostAgentType: input.hostAgentType,
    isSubagent: input.isSubagent,
  });
  return severity === 'hard_stuck_red' ? 'action_required' : 'wait_for_timeout';
}

export function buildStalledCommandDiagnosis(
  input: StalledDiagnosisInput,
): StalledCommandDiagnosis {
  const {
    evaluation,
    elapsedMs,
    probe,
    workerRoleTitle,
    agentType,
    isSubagent,
    isHeadlessExternalTask,
    sensitivity,
    consecutiveStagnantProbes,
    consecutiveHighCpuStagnantProbes,
  } = input;
  const severity = evaluateCommandLivenessSeverity({
    slo: evaluation,
    elapsedMs,
    probe,
    sensitivity,
    consecutiveStagnantProbes,
    consecutiveHighCpuStagnantProbes,
    hostAgentType: agentType,
    isSubagent,
  });
  const actionability: StalledActionability =
    severity === 'hard_stuck_red' ? 'action_required' : 'wait_for_timeout';
  const boundedTool = isBoundedTimeoutTool(input.toolName);
  const elapsedLabel = formatCompactDuration(elapsedMs);
  const projectScopedBaseline = evaluation.exactBaselineP95Ms !== undefined;
  const baselinePart = projectScopedBaseline
    ? `（平时 <${formatCompactDuration(Math.max(1000, evaluation.exactBaselineP95Ms!))}）`
    : '';

  const cleanSubtaskTitle =
    workerRoleTitle !== undefined ? sanitizeWorkerDisplayTitle(workerRoleTitle, 24) : '';
  const prefix = cleanSubtaskTitle.length > 0 ? `子任务「${cleanSubtaskTitle}」的 ` : '';
  const displaySubject = evaluation.displayLabel ?? evaluation.commandKey;
  const commandDisplay = displaySubject === 'shell' ? '命令' : `${displaySubject} `;
  const cmdPromptSubject = displaySubject === 'shell' ? '当前命令' : `「${displaySubject}」`;

  const isMultiCore =
    probe?.verdict === 'multi_core_active' ||
    (probe?.totalSubtreeCpuPercent ?? 0) >= 125 ||
    (probe?.activeWorkersCount ?? 0) >= 2;
  const isSingleCoreHighCpu =
    probe?.verdict === 'single_core_high_cpu' ||
    (probe?.verdict === 'cpu_spin_runaway' && !isMultiCore);

  let cause: string;
  let diagnosisHeadline: string;
  let actionHint: string;
  let fixPart: string;

  const lowerAgent = (agentType ?? '').toLowerCase();
  const isHeadlessHost =
    isHeadlessExternalTask === true || lowerAgent.includes('headless');
  const isIdeHost =
    lowerAgent.includes('antigravity') ||
    lowerAgent.includes('agy') ||
    lowerAgent.includes('cursor') ||
    lowerAgent.includes('windsurf') ||
    lowerAgent.includes('workbuddy') ||
    lowerAgent.includes('codebuddy');

  if (isMultiCore) {
    const cpu = Math.round(probe?.totalSubtreeCpuPercent ?? probe?.cpuPercent ?? 0);
    cause = `正在多核并行计算 (CPU ${cpu}%)`;
    diagnosisHeadline = `${prefix}${displaySubject === 'shell' ? '命令' : displaySubject} ${cause}`;
    actionHint = '多核并行计算中 · 正常推进，无需介入';
    fixPart = '当前多核并行计算仍在推进，可继续等待完成';
  } else if (probe?.blockingKind === 'stopped_or_zombie') {
    cause = '进程处于系统暂停/僵尸态 (SIGSTOP/Z)';
    diagnosisHeadline = `${prefix}${commandDisplay}已运行 ${elapsedLabel}${baselinePart} · ${cause}`;
    actionHint = isHeadlessHost
      ? '无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑'
      : '进程已挂起 · 切回终端恢复 (fg) 或终止';
    fixPart = evaluation.targetedFixHint ?? '进程已被暂停或进入僵尸态，请切回终端执行 fg 恢复或终止后重试';
  } else if (
    probe?.blockingKind === 'stdin_or_tty' ||
    (severity === 'hard_stuck_red' &&
      hasH2BlockingAntiPattern(evaluation) &&
      probe?.verdict === 'waiting_io_or_input')
  ) {
    cause = '阻塞在终端输入或交互确认 (CPU 0%)';
    diagnosisHeadline = `${prefix}${commandDisplay}已运行 ${elapsedLabel}${baselinePart} · ${cause}`;
    actionHint = isHeadlessHost
      ? '无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑'
      : '等待终端输入无法继续 · 切回窗口停止并改用非交互参数';
    fixPart =
      evaluation.targetedFixHint ??
      '请检查是否在等待标准输入或交互确认，改为非交互参数或输入重定向后重试';
  } else if (probe?.blockingKind === 'network_syn_or_halfclose') {
    cause = '网络连接建立失败或半关闭挂起';
    diagnosisHeadline = `${prefix}${commandDisplay}已运行 ${elapsedLabel}${baselinePart} · ${cause}`;
    actionHint = isHeadlessHost
      ? '无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑'
      : '网络连接异常挂起 · 建议切回窗口检查或重跑';
    fixPart =
      evaluation.targetedFixHint ??
      '请检查网络连通性、代理配置或加上请求超时参数后重试';
  } else if (isSingleCoreHighCpu && severity === 'suspect_amber') {
    const cpu = probe?.cpuPercent !== undefined ? Math.round(probe.cpuPercent) : 100;
    cause = `CPU ${cpu}% 单核持续高占用，暂无新输出推进`;
    diagnosisHeadline = `${prefix}${commandDisplay}已运行 ${elapsedLabel}${baselinePart} · ${cause}`;
    actionHint = '单线程满载且无新输出 · 若属正常重计算可点「正常，别提醒」';
    fixPart =
      evaluation.targetedFixHint ??
      '请确认是否属正常单线程重计算；若异常可缩小输入范围或检查正则回溯/死循环';
  } else if (
    severity === 'hard_stuck_red' &&
    probe?.verdict === 'waiting_io_or_input' &&
    (probe.blockingKind === 'disk_or_sleep' || probe.blockingKind === undefined)
  ) {
    cause = '进程长时间零 CPU 且无输出推进';
    diagnosisHeadline = `${prefix}${commandDisplay}已运行 ${elapsedLabel}${baselinePart} · ${cause}`;
    actionHint = isHeadlessHost
      ? '无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑'
      : isIdeHost && isSubagent === true
        ? '子任务疑似死挂 · 复制止损指令发给主控中止或重派'
        : '进程长时间无进展 · 可切回窗口检查或点「正常，别提醒」';
    fixPart =
      evaluation.targetedFixHint ??
      '请检查外部依赖是否无响应或存在死锁，缩小范围或带超时重试';
  } else {
    const probeCause = describeProbeVerdict(probe);
    cause =
      evaluation.reasonSummary ??
      probeCause ??
      (actionability === 'wait_for_timeout'
        ? boundedTool
          ? '工具会在超时后自动回收'
          : '进程仍在运行中，可继续观察或手动介入'
        : '进程长时间无进展');
    diagnosisHeadline = `${prefix}${commandDisplay}已运行 ${elapsedLabel}${baselinePart} · ${cause}`;
    fixPart =
      evaluation.targetedFixHint ??
      (probe?.verdict === 'waiting_io_or_input'
        ? '请检查是否在阻塞等待标准输入、交互确认或网络响应，加上非交互/超时参数后重试'
        : '请先说明卡住原因，缩小范围或改用更快、带超时的命令重试');

    if (severity === 'suspect_amber') {
      actionHint =
        probe?.blockingKind === 'network_established'
          ? '耗时偏长 · 若属正常慢请求可点「正常，别提醒」'
          : '单线程满载且无新输出 · 若属正常重计算可点「正常，别提醒」';
    } else if (actionability === 'wait_for_timeout') {
      actionHint = boundedTool
        ? '暂无需介入 · 等待工具超时自动回收，超 2 分钟仍无进展再处理'
        : '进程仍在运行中 · 如长时间无新输出请切回窗口检查';
    } else if (isHeadlessHost) {
      actionHint = '无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑';
    } else if (isIdeHost && isSubagent === true) {
      actionHint = '子任务疑似死挂 · 复制止损指令发给主控中止或重派';
    } else if (isIdeHost) {
      actionHint = '进程长时间无进展 · 可切回窗口检查或点「正常，别提醒」';
    } else {
      actionHint = '不会自动恢复 · 切终端按 Esc 中断，再粘纠偏';
    }
  }

  const steeringPrompt =
    actionability === 'action_required' && isIdeHost && isSubagent === true
      ? `子任务${cleanSubtaskTitle.length > 0 ? `「${cleanSubtaskTitle}」` : ''}的${cmdPromptSubject}已运行 ${elapsedLabel}${baselinePart}仍无响应（${cause}），请中止该子任务或改用更轻量的分步方案重派：${fixPart}。`
      : `${cmdPromptSubject}已运行 ${elapsedLabel}${baselinePart}仍无响应（${cause}），请先说明当前进展或中止后重试：${fixPart}。`;

  return {
    commandKey: evaluation.commandKey,
    tier: evaluation.tier,
    elapsedMs,
    ...(evaluation.exactBaselineP95Ms === undefined
      ? {}
      : { expectedP95Ms: evaluation.exactBaselineP95Ms }),
    effectiveTimeoutMs: evaluation.effectiveTimeoutMs,
    antiPatterns: evaluation.antiPatterns,
    ...(probe === undefined || probe.verdict === 'not_found'
      ? {}
      : { probeVerdict: probe.verdict }),
    ...(probe?.detail === undefined ? {} : { probeDetail: probe.detail }),
    diagnosisHeadline,
    steeringPrompt,
    actionability,
    actionHint,
    severity,
    ...(probe?.pid === undefined ? {} : { pid: probe.pid }),
    projectScopedBaseline,
  };
}

function describeProbeVerdict(probe: ProcessProbeResult | undefined): string | undefined {
  if (probe === undefined || probe.verdict === 'not_found') return undefined;
  if (
    probe.verdict === 'multi_core_active' ||
    (probe.totalSubtreeCpuPercent ?? 0) >= 125 ||
    (probe.activeWorkersCount ?? 0) >= 2
  ) {
    const cpu = Math.round(probe.totalSubtreeCpuPercent ?? probe.cpuPercent ?? 0);
    return `正在多核并行计算 (CPU ${cpu}%)`;
  }
  if (probe.verdict === 'single_core_high_cpu' || probe.verdict === 'cpu_spin_runaway') {
    const cpu =
      probe.cpuPercent !== undefined ? `CPU ${Math.round(probe.cpuPercent)}%` : '单核满载';
    return `${cpu} 单核持续高占用，暂无新输出推进`;
  }
  if (probe.verdict === 'waiting_io_or_input') {
    switch (probe.blockingKind) {
      case 'stopped_or_zombie':
        return '进程处于系统暂停/僵尸态 (SIGSTOP/Z)';
      case 'stdin_or_tty':
        return '阻塞在终端输入或交互确认 (CPU 0%)';
      case 'network_syn_or_halfclose':
        return '网络连接建立失败或半关闭挂起';
      case 'network_established':
        return '远端接口长时间无响应 (连接已建立但零推进)';
      case 'disk_or_sleep':
      default:
        return '进程长时间零 CPU 且无输出推进';
    }
  }
  return undefined;
}
