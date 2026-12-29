import { hasHardCompileOrSyntaxError, isSandboxBlockedFailure } from './action-classifier.js';
import { isNoiseFilePath, isVerificationOutputFeature } from './code-change-analyzer.js';
import { classifyFilePath } from './file-classifier.js';
import { splitShellPipeSegments, splitShellStatements } from './shell-command-utils.js';
import type {
  ActionStartedFact,
  DeliveryReceipt,
  DeliveryVerificationScope,
  FactEvent,
  GuardrailAlert,
  GuardrailCode,
  TechStack,
} from './types.js';

// ============================================================================
// Pure 0-Token Delivery QA Receipt & Runtime Guardrail Engine
//
// Zero Node I/O, zero clocks, zero LLM calls, 100% deterministic.
// ============================================================================

const CODE_FILE_EXTENSIONS: ReadonlySet<string> = new Set<string>([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'swift',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'css',
  'scss',
  'less',
  'html',
  'vue',
  'svelte',
  'sql',
  'sh',
  'bash',
  'zsh',
  'json',
  'yaml',
  'yml',
  'toml',
  'plist',
  'xml',
  'proto',
  'graphql',
]);

const KNOWN_SCOPE_ROOT_DIRS: ReadonlySet<string> = new Set<string>([
  'src',
  'test',
  'tests',
  'macos',
  'extension',
  'extensions',
  'app',
  'apps',
  'packages',
  'package',
  'pkg',
  'lib',
  'cmd',
  'internal',
  'scripts',
  'config',
  'public',
  'assets',
  'components',
  'pages',
  'views',
  'sources',
  'dist',
  'server',
  'client',
  'web',
  'ios',
  'android',
]);

const PROSE_SLASH_PAIRS: ReadonlySet<string> = new Set<string>([
  'pass/fail',
  'true/false',
  'red/amber',
  'yes/no',
  'on/off',
  'read/write',
  'and/or',
  'cli/app',
  'api/sdk',
  'ui/ux',
  'ios/macos',
  'macos/ios',
  'html/css',
  'json/yaml',
  'http/https',
  'get/post',
  'l1/l2',
  't1/t2',
  'input/output',
  'start/end',
  'before/after',
  'good/bad',
  'bad/good',
]);

const FRAMEWORK_PROSE_NAMES: ReadonlySet<string> = new Set<string>([
  'Node.js',
  'Next.js',
  'Vue.js',
  'React.js',
  'Nuxt.js',
  'Express.js',
  'Electron.js',
  'Three.js',
  'Angular.js',
  'Ember.js',
  'Nest.js',
  'Bun.js',
  'Deno.js',
  'D3.js',
  'Chart.js',
]);

const CHURN_WHILE_FAILING_MUTATION_THRESHOLD = 8;
const CHURN_WHILE_FAILING_VERIFY_FAIL_THRESHOLD = 3;
const UNVERIFIED_BURST_THRESHOLD = 5;
const MAX_FAIL_SUMMARY_CHARS = 48;

export interface DeliveryReceiptInput {
  readonly facts: readonly FactEvent[];
  readonly hasErrorLoop?: boolean;
  readonly cwd?: string;
}

export interface RuntimeGuardrailInput {
  readonly facts: readonly FactEvent[];
  readonly userPrompt: string;
  readonly cwd?: string;
  readonly errorLoopInfo?: {
    readonly count: number;
    readonly errorSummary?: string;
  };
  readonly stalledInfo?: {
    readonly stepLabel?: string;
    readonly elapsedSec?: number;
  };
}

// ---------------------------------------------------------------------------
// Shared Pure Helpers
// ---------------------------------------------------------------------------

function normalizePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
}

function normalizeDir(dirPath: string): string {
  const norm = dirPath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  return norm;
}

function basenameOf(filePath: string): string {
  const norm = filePath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  const idx = norm.lastIndexOf('/');
  const tail = idx >= 0 ? norm.slice(idx + 1) : norm;
  return tail.length > 0 ? tail : norm;
}

function extensionOf(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0 || idx === fileName.length - 1) {
    return '';
  }
  return fileName.slice(idx).toLowerCase();
}

function clipText(text: string, max: number): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= max) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function toProjectRelativePath(filePath: string, cwd?: string): string {
  const normFile = normalizePath(filePath);
  if (cwd === undefined) {
    return normFile;
  }
  const normCwd = normalizeDir(cwd);
  if (normCwd.length === 0) {
    return normFile;
  }
  if (normFile === normCwd) {
    return '.';
  }
  const prefix = `${normCwd}/`;
  if (normFile.startsWith(prefix)) {
    return normFile.slice(prefix.length);
  }
  return normFile;
}

export const GUARDRAIL_PRIORITY: Readonly<Record<GuardrailCode, number>> = {
  unverified_burst: 1,
  explicit_scope_drift: 2,
  churn_while_failing: 3,
  error_loop: 4,
  policy_violation: 5,
  file_conflict: 5,
  stalled: 6,
};

export function formatTopFileNames(paths: readonly string[], limit = 3): string {
  const names: string[] = [];
  for (const filePath of paths) {
    const name = basenameOf(filePath);
    if (name.length > 0 && !names.includes(name)) {
      names.push(name);
    }
  }
  if (names.length === 0) {
    return '相关文件';
  }
  if (names.length <= limit) {
    return names.join('、');
  }
  return `${names.slice(0, limit).join('、')} 等 ${names.length} 个文件`;
}

const COMPOUND_TEST_STAGE_RE =
  /\b(?:swift\s+test|vitest|jest|mocha|pytest|go\s+test|cargo\s+(?:test|nextest)|mvn(?:w)?\b[^;&|\n]*\btest\b|gradle(?:w)?\b[^;&|\n]*(?::|\s)test\b|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+(?:run\s+)?test\b|python3?\s+-m\s+(?:pytest|unittest|doctest))\b/iu;

const COMPOUND_BUILD_STAGE_RE =
  /\b(?:swift\s+build|vite\s+build|cargo\s+(?:build|check)|go\s+build|mvn(?:w)?\b[^;&|\n]*\b(?:compile|package|verify)\b|gradle(?:w)?\b[^;&|\n]*(?::|\s)(?:build|compile|assemble)\b|npm\s+run\s+build\b|pnpm\s+(?:run\s+)?build\b|yarn\s+(?:run\s+)?build\b|xcodebuild)\b/iu;

const FILTER_PIPE_BIN_RE = /^(?:grep|egrep|fgrep|rg|head|tail|wc|cat|awk|sed|cut|sort|uniq)\b/iu;

function lastBuildOrTestStageKind(command: string): 'test' | 'build' | undefined {
  const statements = splitShellStatements(command);
  let lastKind: 'test' | 'build' | undefined;
  for (const stmt of statements) {
    const pipes = splitShellPipeSegments(stmt);
    // Strip trailing filter pipes (`| grep ...`, `| tail ...`, `| head ...`).
    let end = pipes.length;
    while (end > 1 && FILTER_PIPE_BIN_RE.test(pipes[end - 1]!.trim())) {
      end -= 1;
    }
    const core = pipes.slice(0, end).join(' | ').trim();
    if (COMPOUND_TEST_STAGE_RE.test(core)) {
      lastKind = 'test';
    } else if (COMPOUND_BUILD_STAGE_RE.test(core)) {
      lastKind = 'build';
    }
  }
  return lastKind;
}

/**
 * 组合命令（如 `npx vite build && git push ... && ... | grep ...`）中，
 * 前半段编译已明确打印成功标志，仅末尾管道/grep 退出码为 1 时，不应把整个波次误判为「带伤停机」。
 */
function isCompoundVerifyPassedDespiteTrailingExit(
  command: string | undefined,
  output: string | undefined,
): boolean {
  if (command === undefined || output === undefined) {
    return false;
  }
  const hasTrailingGrepPipe =
    /\|\s*(?:grep|egrep|fgrep|rg)(?:\s+(?:"[^"]*"|'[^']*'|[^|;&\n"'])+)*(?:\s*\|\s*(?:head|tail|wc|cat)\b(?:\s+(?:"[^"]*"|'[^']*'|[^|;&\n"'])+)*)?\s*$/iu.test(
      command.trim(),
    );
  if (!hasTrailingGrepPipe) {
    return false;
  }

  const hasFailureMarker =
    /^(?:\s*(?:FAIL|FAILED)\b|\s*(?:AssertionError|SyntaxError|ReferenceError|TypeError|RangeError):|\s*error TS\d+:|\s*(?:Build failed|compilation failed|Cannot find module|ELIFECYCLE|npm ERR!|npm error)\b)/mu.test(
      output,
    ) ||
    /\b(?:Tests?|Test Files?)\s*:?\s*[^\n]*\b[1-9]\d*\s+failed\b/iu.test(output) ||
    /\b[1-9]\d*\s+failed\b/iu.test(output) ||
    /\b[1-9]\d*\s+failures?\b/iu.test(output) ||
    /\bBUILD FAILURE\b/u.test(output) ||
    /\bErrors:\s*[1-9]\d*\b/u.test(output) ||
    /\bFailures:\s*[1-9]\d*\b/u.test(output) ||
    /\bpanic:/u.test(output) ||
    /\bFAIL:\s+Test/u.test(output) ||
    /\bTraceback\b/u.test(output) ||
    /\berror\[E\d+\]/u.test(output) ||
    /\bfailed\s+\([1-9]/iu.test(output) ||
    /\bexit(?:ed)?(?:\s+with)?\s+code\s+[1-9]\d*\b/iu.test(output);
  if (hasFailureMarker) {
    return false;
  }

  const lastStageKind = lastBuildOrTestStageKind(command);
  if (lastStageKind === 'test') {
    return (
      /\b0 failed\b/iu.test(output) ||
      /\bwith\s+0\s+failures?\b/iu.test(output) ||
      /Test run with\s+\d+\s+tests?.*passed/iu.test(output) ||
      /\b(?:Tests?|Test Files?)\s*:?\s*[^\n]*\b[1-9]\d*\s+passed\b/iu.test(output) ||
      /\bBUILD SUCCESS\b/u.test(output) ||
      /\btest result:\s*ok\b/iu.test(output) ||
      /^ok\s+\S+/mu.test(output)
    );
  }
  if (lastStageKind === 'build') {
    return (
      /✓\s*built in\s+\d/iu.test(output) ||
      /\bBuild complete!/u.test(output) ||
      /\bBUILD SUCCESS\b/u.test(output) ||
      /\bFinished\s+`?(?:dev|release|test)`?/iu.test(output)
    );
  }

  return (
    /✓\s*built in\s+\d/iu.test(output) ||
    /\bBuild complete!/u.test(output) ||
    /\b0 failed\b/iu.test(output)
  );
}

function firstCleanErrorLine(raw: string | undefined): string | undefined {
  const text = nonEmptyText(raw);
  if (text === undefined) {
    return undefined;
  }
  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return undefined;
  }
  return clipText(firstLine, 64);
}

function shortVerifyCommandName(started: ActionStartedFact): string | undefined {
  const raw = (started.command ?? '').replace(/\s+/gu, ' ').trim();
  if (raw.length === 0) {
    return undefined;
  }
  const lowered = raw.toLowerCase();
  const pkg = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?([a-z0-9:_-]+)/u.exec(lowered);
  if (pkg !== null && pkg[1] !== undefined && pkg[3] !== undefined) {
    return `${pkg[1]} ${pkg[2] === undefined ? '' : 'run '}${pkg[3]}`;
  }
  const known: readonly (readonly [RegExp, string])[] = [
    [/\bswift\s+test\b/u, 'swift test'],
    [/\bswift\s+build\b/u, 'swift build'],
    [/\bxcodebuild\b/u, 'xcodebuild'],
    [/\bvitest\b/u, 'vitest'],
    [/\btsc\b/u, 'tsc'],
    [/\bvite\s+build\b/u, 'vite build'],
    [/\bmrn-verify\b/u, 'mrn-verify'],
    [/\bplaywright\b/u, 'playwright'],
    [/\bmcak\s+dev\b/u, 'mcak dev'],
    [/\bmcak\s+doctor\b/u, 'mcak doctor'],
    [/\bpytest\b/u, 'pytest'],
    [/\bgo\s+test\b/u, 'go test'],
    [/\bcargo\s+test\b/u, 'cargo test'],
    [/\bplutil\s+-lint\b/u, 'plutil -lint'],
    [/\bjq\b/u, 'jq'],
    [/\byamllint\b/u, 'yamllint'],
    [/\bxmllint\b/u, 'xmllint'],
    [/\bactionlint\b/u, 'actionlint'],
    [/\bbuf\s+lint\b/u, 'buf lint'],
    [/\bbash\s+-n\b/u, 'bash -n'],
    [/\bsh\s+-n\b/u, 'sh -n'],
    [/\bzsh\s+-n\b/u, 'zsh -n'],
    [/\bdocker(?:\s+compose|-compose)\b.*\sconfig\b/u, 'docker compose config'],
    [/\bhelm\s+lint\b/u, 'helm lint'],
  ];
  for (const [pattern, label] of known) {
    if (pattern.test(lowered)) {
      return label;
    }
  }
  const scriptMatch = /([\w./-]+\.(?:sh|bash|mjs|cjs|js|ts|py|swift))\b/u.exec(raw);
  if (scriptMatch?.[1] !== undefined) {
    return basenameOf(scriptMatch[1]);
  }
  return undefined;
}

function formatVerifyPassSummary(
  started: ActionStartedFact,
  outputSummary: string | undefined,
): string {
  const cleaned = nonEmptyText(outputSummary);
  if (cleaned !== undefined) {
    if (cleaned === '执行成功' || cleaned === '校验通过') {
      const cmd = shortVerifyCommandName(started);
      return cmd === undefined ? '验证通过' : `${cmd} 通过`;
    }
    return clipText(cleaned, 36);
  }
  const cmd = shortVerifyCommandName(started);
  return cmd === undefined ? '验证通过' : `${cmd} 通过`;
}

function sortFactsChronologically(facts: readonly FactEvent[]): FactEvent[] {
  return [...facts].sort((left, right) => left.ts - right.ts);
}

// ---------------------------------------------------------------------------
// A. Document / Config / Noise Exemption
// ---------------------------------------------------------------------------

/**
 * Returns true for scratch/noise files, pure documentation, data payloads, or lockfiles
 * that should NOT count toward the default compile/test delivery gate.
 */
export function isExemptDocOrConfigPath(filePath: string): boolean {
  return !classifyFilePath(filePath).countsForDefaultDeliveryGate;
}

// ---------------------------------------------------------------------------
// B. Cross-Stack Detection & Strict Post-Last-Mutation Delivery QA Receipt
// ---------------------------------------------------------------------------

const TECH_STACK_NAME: Readonly<Record<TechStack, string>> = {
  ts: 'TypeScript/JS',
  swift: 'Swift',
  python: 'Python',
  go: 'Go',
  rust: 'Rust',
  java: 'Java/Kotlin',
};

const TECH_STACK_VERIFY_HINT: Readonly<Record<TechStack, string>> = {
  ts: 'npm run typecheck / vitest',
  swift: 'swift test / xcodebuild',
  python: 'pytest',
  go: 'go test',
  rust: 'cargo test',
  java: 'mvn test / gradle test',
};

const GENERIC_VERIFY_RUNNER_PATTERN =
  /\b(?:bazel|buck|playwright|cypress|mrn-verify|plutil\s+-lint|yamllint|xmllint|actionlint|buf\s+lint|helm\s+lint|jq)\b|\bdocker(?:\s+compose|-compose)\b[^;&|\n]*\sconfig\b|\b(?:bash|sh|zsh)\s+-n\b|(?:^|[\s/])(?:cap(?=[._-]|\b)|capture[\w.-]*|screenshot[\w.-]*)|(?:^|[\s/])(?:regress[\w.-]*|verify[\w.-]*|check[\w.-]*|validate[\w.-]*|(?:[\w.-]*[._-])?ci(?:[._-][\w.-]*)?)\.(?:sh|bash)\b|(?:^|\s)(?:(?:bash|sh|zsh|dash)\s+)?(?:\.?\/)?(?:[\w.-]+\/)*(?:ci|regress|verify)\/[\w.-]+\.(?:sh|bash)\b/iu;

const MAKE_JUST_VERIFY_TARGET_RE =
  /\b(?:make|gmake|just)\b(?:\s+(?:-[A-Za-z]+\s+\S+|-[A-Za-z]+|\w+=\S+))*\s*(?:$|[;&|\n]|(?:test|check|build|verify|lint|ci|all|compile|typecheck|release|package|validate|regress|e2e)\b)/iu;

const MAKE_JUST_NON_VERIFY_TARGET_RE =
  /\b(?:make|gmake|just)\b(?:\s+(?:-[A-Za-z]+\s+\S+|-[A-Za-z]+|\w+=\S+))*\s+(?:clean|distclean|help|fmt|format|prune|setup|init|info|list|version)\b/iu;

const TS_VERIFY_PATTERN =
  /\b(?:npm|pnpm|yarn|bun|npx|pnpx|bunx|tsc|vitest|jest|eslint|biome|oxlint|tsup|rollup|webpack|tsx|ts-node)\b|\bvite\s+build\b|\bnode\b[^;&|\n]*\s--test\b|[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)\b/iu;

const SWIFT_VERIFY_PATTERN =
  /\bswift\s+(?:build|test|package|run)\b|\bxcodebuild\b|\bswiftlint\b|\bmcak\b|[\w./-]+\.swift\b|(?:^|\s)(?:(?:bash|sh|zsh)\s+)?(?:\.\/)?macos\/scripts\/(?:build|test|verify|check|release)[\w.-]*\.sh\b/iu;

const PYTHON_VERIFY_PATTERN =
  /\b(?:pytest|mypy|pyright|ruff|flake8|pylint)\b|\bpython3?\s+-m\s+(?:pytest|unittest|mypy|pyright|ruff|flake8|pylint|coverage|doctest)\b|[\w./-]+\.py\b/iu;

const GO_VERIFY_PATTERN =
  /\bgo\s+(?:test|build|vet)\b|\b(?:golangci-lint|staticcheck)\b/iu;

const RUST_VERIFY_PATTERN =
  /\bcargo\b(?:\s+(?:\+\S+|--color(?:=\S+)?|--offline|--frozen|--locked|-q|--quiet|-v|--verbose))*\s+(?:test|check|build|clippy|nextest|doc|fmt\b[^;&|\n]*--check)\b/iu;

const JAVA_VERIFY_PATTERN =
  /\b(?:mvn|mvnw|gradle|gradlew|kotlinc|javac)\b/iu;

/**
 * Detects the source tech stack of a file path by extension.
 * Neutral config/shell/markup files return `undefined` so they never trigger cross-stack mismatches.
 */
export function detectFileTechStack(filePath: string): TechStack | undefined {
  return classifyFilePath(filePath).techStack;
}

/**
 * Scans a verification command for all tech stack hints it covers.
 * Generic multi-stack / E2E / visual runners or commands with no specific stack hint return `'all'`.
 */
export function detectVerifyCommandStacks(
  command: string | undefined,
): 'all' | ReadonlySet<TechStack> {
  const cleaned = nonEmptyText(command);
  if (cleaned === undefined) {
    return 'all';
  }
  if (GENERIC_VERIFY_RUNNER_PATTERN.test(cleaned)) {
    return 'all';
  }
  if (
    MAKE_JUST_VERIFY_TARGET_RE.test(cleaned) &&
    !MAKE_JUST_NON_VERIFY_TARGET_RE.test(cleaned)
  ) {
    return 'all';
  }
  const stacks = new Set<TechStack>();
  if (TS_VERIFY_PATTERN.test(cleaned)) {
    stacks.add('ts');
  }
  if (SWIFT_VERIFY_PATTERN.test(cleaned)) {
    stacks.add('swift');
  }
  if (PYTHON_VERIFY_PATTERN.test(cleaned)) {
    stacks.add('python');
  }
  if (GO_VERIFY_PATTERN.test(cleaned)) {
    stacks.add('go');
  }
  if (RUST_VERIFY_PATTERN.test(cleaned)) {
    stacks.add('rust');
  }
  if (JAVA_VERIFY_PATTERN.test(cleaned)) {
    stacks.add('java');
  }
  // Do NOT fall back to 'all' for non-verify make targets (e.g. `make clean`)
  // or unrecognized commands (e.g. `python3 -m json.tool`, `cargo --version`).
  return stacks;
}

export function formatTechStackName(stack: TechStack): string {
  return TECH_STACK_NAME[stack];
}

export function formatTechStackVerifyHint(stack: TechStack): string {
  return TECH_STACK_VERIFY_HINT[stack];
}

export function buildCrossStackUncoveredReceipt(
  mutatedSourceFiles: number,
  uncoveredStacks: readonly TechStack[],
  uncoveredFiles: readonly string[],
  gitReconciled = false,
  verifiedStacks?: readonly (TechStack | 'all')[],
): DeliveryReceipt {
  const isSwiftOnly = uncoveredStacks.length === 1 && uncoveredStacks[0] === 'swift';
  const stackNames = uncoveredStacks.map(formatTechStackName).join('、');
  const displayStack = isSwiftOnly ? 'Swift' : stackNames;
  const verifyTarget = isSwiftOnly ? 'Swift/Xcode' : stackNames;
  const topUncovered = formatTopFileNames(uncoveredFiles, 3);
  const hints = uncoveredStacks.map(formatTechStackVerifyHint).join(' / ');
  const preservedVerifiedStacks =
    verifiedStacks?.filter(
      (stack): stack is TechStack => stack !== 'all' && !uncoveredStacks.includes(stack),
    ) ?? [];
  return {
    verdict: 'unverified_mutation',
    summary: `改 ${mutatedSourceFiles} 文件 · 改动含 ${displayStack}，但未跑 ${verifyTarget} 校验`,
    mutatedSourceFiles,
    uncoveredStacks: [...uncoveredStacks],
    ...(preservedVerifiedStacks.length > 0 ? { verifiedStacks: preservedVerifiedStacks } : {}),
    followUpPrompt: `你修改了 ${topUncovered}，但尚未运行 ${verifyTarget} 相关校验。请补跑 ${hints} 确认无回归后再交付。`,
    ...(gitReconciled ? { gitReconciled: true } : {}),
  };
}

/**
 * Computes a deterministic 0-token delivery QA receipt from one turn's facts.
 * Any non-exempt source mutation strictly after the latest passing verify, or any
 * mutated tech stack lacking a matching passing verify after its last mutation,
 * downgrades the verdict to `unverified_mutation`.
 */
export function evaluateDeliveryReceipt(input: DeliveryReceiptInput): DeliveryReceipt {
  const facts = sortFactsChronologically(input.facts);
  const callMap = new Map<string, { readonly fact: ActionStartedFact; readonly order: number }>();
  const mutatedSourceFiles: string[] = [];
  const mutatedRealCodeFiles: string[] = [];
  const mutatedNonCodeFiles: string[] = [];
  let mutationsAfterLastPass: string[] = [];

  const lastMutatedOrderByStack = new Map<TechStack, number>();
  const lastMutatedTsByStack = new Map<TechStack, number>();
  const mutatedFilesByStack = new Map<TechStack, string[]>();
  const lastVerifyPassOrderByStack = new Map<TechStack, number>();
  let lastAllVerifyPassOrder = -1;
  let verifiedStacksAfterLastMutation: (TechStack | 'all')[] = [];
  let passedVerifyCommandsAfterLastMutation: string[] = [];

  let lastSourceMutationTs = 0;
  let lastSourceMutationOrder = -1;
  let lastVerifyPassTs = 0;
  let lastVerifyPassOrder = -1;
  let lastVerifyPassSummary: string | undefined;
  let lastVerifyFailTs = 0;
  let lastVerifyFailOrder = -1;
  let lastVerifyFailSummary: string | undefined;
  let lastVerifyFailSandboxBlocked = false;
  let lastVerifyFailCommand: string | undefined;
  let lastErrorTs = 0;
  let lastErrorOrder = -1;
  let lastRecoveryOrder = -1;
  let lastFinishedIsError = false;
  let lastFinishedErrorSummary: string | undefined;

  const isStartedAtOrAfter = (
    startedEntry: { readonly fact: ActionStartedFact; readonly order: number },
    thresholdTs: number,
    thresholdOrder: number,
  ): boolean =>
    thresholdOrder < 0 ||
    startedEntry.fact.ts > thresholdTs ||
    (startedEntry.fact.ts === thresholdTs && startedEntry.order >= thresholdOrder);

  for (let order = 0; order < facts.length; order += 1) {
    const fact = facts[order];
    if (fact === undefined) {
      continue;
    }
    if (fact.kind === 'action_started') {
      callMap.set(fact.callId, { fact, order });
      if (fact.category === 'mutate' && fact.targetPath !== undefined) {
        const cls = classifyFilePath(fact.targetPath);
        const relPath = toProjectRelativePath(fact.targetPath, input.cwd);
        if (cls.countsForDefaultDeliveryGate) {
          if (!mutatedSourceFiles.includes(relPath)) {
            mutatedSourceFiles.push(relPath);
          }
          if (cls.role === 'source_code' && !mutatedRealCodeFiles.includes(relPath)) {
            mutatedRealCodeFiles.push(relPath);
          }
          lastSourceMutationTs = fact.ts;
          lastSourceMutationOrder = order;
          verifiedStacksAfterLastMutation = [];
          passedVerifyCommandsAfterLastMutation = [];
          const effectiveStack = cls.techStack ?? cls.inferredConfigStack;
          if (effectiveStack !== undefined) {
            lastMutatedOrderByStack.set(effectiveStack, order);
            lastMutatedTsByStack.set(effectiveStack, fact.ts);
            const list = mutatedFilesByStack.get(effectiveStack);
            if (list === undefined) {
              mutatedFilesByStack.set(effectiveStack, [relPath]);
            } else if (!list.includes(relPath)) {
              list.push(relPath);
            }
          }
          if (lastVerifyPassOrder >= 0) {
            if (!mutationsAfterLastPass.includes(relPath)) {
              mutationsAfterLastPass.push(relPath);
            }
          }
        } else if (cls.isVisibleChange) {
          if (!mutatedNonCodeFiles.includes(relPath)) {
            mutatedNonCodeFiles.push(relPath);
          }
        }
      }
      continue;
    }

    if (fact.kind === 'action_finished') {
      const startedEntry = callMap.get(fact.callId);
      const started = startedEntry?.fact;
      lastFinishedIsError = fact.isError;
      if (fact.isError) {
        lastErrorTs = fact.ts;
        lastErrorOrder = order;
        lastFinishedErrorSummary = firstCleanErrorLine(fact.errorSummary ?? fact.outputSummary);
      } else if (
        started?.category === 'mutate' ||
        (startedEntry !== undefined &&
          (started?.category === 'verify' || started?.category === 'probe') &&
          isStartedAtOrAfter(startedEntry, lastErrorTs, lastErrorOrder))
      ) {
        lastRecoveryOrder = order;
      }

      const isVerify =
        started?.category === 'verify' ||
        (started?.category === 'probe' &&
          isVerificationOutputFeature(fact.outputSummary ?? fact.errorSummary));
      if (!isVerify || started === undefined || startedEntry === undefined) {
        continue;
      }
      const verifyEffectivelyPassed =
        !fact.isError ||
        isCompoundVerifyPassedDespiteTrailingExit(
          started.command,
          fact.errorSummary ?? fact.outputSummary,
        );
      if (verifyEffectivelyPassed) {
        const isFreshAfterAllMutations = isStartedAtOrAfter(
          startedEntry,
          lastSourceMutationTs,
          lastSourceMutationOrder,
        );
        const rawCmdStacks = detectVerifyCommandStacks(started.command);
        const verifyOutputText = fact.outputSummary ?? fact.errorSummary ?? '';
        const cmdStacks: 'all' | ReadonlySet<TechStack> =
          rawCmdStacks === 'all' || rawCmdStacks.size > 0
            ? rawCmdStacks
            : started.category === 'probe' && isVerificationOutputFeature(verifyOutputText)
              ? /\bSwift\b|Executed\s+\d+\s+tests?/iu.test(verifyOutputText)
                ? new Set<TechStack>(['swift'])
                : 'all'
              : rawCmdStacks;
        if (isFreshAfterAllMutations) {
          lastVerifyPassTs = fact.ts;
          lastVerifyPassOrder = order;
          lastVerifyPassSummary = formatVerifyPassSummary(started, fact.outputSummary);
          mutationsAfterLastPass = [];

          const trimmedCmd = started.command?.trim();
          if (
            trimmedCmd !== undefined &&
            trimmedCmd.length > 0 &&
            !passedVerifyCommandsAfterLastMutation.includes(trimmedCmd)
          ) {
            passedVerifyCommandsAfterLastMutation.push(trimmedCmd);
          }

          if (cmdStacks === 'all') {
            lastAllVerifyPassOrder = order;
            verifiedStacksAfterLastMutation = ['all'];
          } else {
            for (const stack of cmdStacks) {
              lastVerifyPassOrderByStack.set(stack, order);
              if (
                !verifiedStacksAfterLastMutation.includes('all') &&
                !verifiedStacksAfterLastMutation.includes(stack)
              ) {
                verifiedStacksAfterLastMutation.push(stack);
              }
            }
          }
        } else if (cmdStacks !== 'all') {
          for (const stack of cmdStacks) {
            const stackMutOrder = lastMutatedOrderByStack.get(stack) ?? -1;
            const stackMutTs = lastMutatedTsByStack.get(stack) ?? 0;
            if (isStartedAtOrAfter(startedEntry, stackMutTs, stackMutOrder)) {
              lastVerifyPassOrderByStack.set(stack, order);
            }
          }
        }
      } else {
        lastVerifyFailTs = fact.ts;
        lastVerifyFailOrder = order;
        const rawFailText = fact.errorSummary ?? fact.outputSummary;
        lastVerifyFailSummary = firstCleanErrorLine(rawFailText);
        lastVerifyFailSandboxBlocked =
          (fact.sandboxBlocked === true && !hasHardCompileOrSyntaxError(rawFailText)) ||
          isSandboxBlockedFailure(rawFailText);
        const trimmedCmd = started.command?.trim();
        lastVerifyFailCommand =
          trimmedCmd !== undefined && trimmedCmd.length > 0 ? trimmedCmd : undefined;
      }
    }
  }

  const verifyFailedAfterPass =
    lastVerifyFailOrder >= 0 &&
    (lastVerifyPassOrder < 0 ||
      lastVerifyFailTs > lastVerifyPassTs ||
      (lastVerifyFailTs === lastVerifyPassTs && lastVerifyFailOrder > lastVerifyPassOrder));

  const passedAfterLastMutation =
    lastVerifyPassOrder >= 0 &&
    (lastVerifyPassTs > lastSourceMutationTs ||
      (lastVerifyPassTs === lastSourceMutationTs && lastVerifyPassOrder >= lastSourceMutationOrder));

  const hasUnrecoveredErrorLoop =
    input.hasErrorLoop === true &&
    !passedAfterLastMutation &&
    (lastErrorOrder < 0 || lastFinishedIsError || lastRecoveryOrder < lastErrorOrder);

  const mutatedCount = mutatedSourceFiles.length;
  const mutatedRealCodeCount = mutatedRealCodeFiles.length;
  const nonCodeCount = mutatedNonCodeFiles.length;
  const verificationScope: DeliveryVerificationScope =
    mutatedCount === 0 ? 'none' : mutatedRealCodeCount === 0 ? 'config' : 'code';

  if (mutatedCount === 0) {
    const cleanPassOnly =
      !verifyFailedAfterPass && !hasUnrecoveredErrorLoop && lastVerifyPassOrder >= 0;
    const passMeta = {
      ...(cleanPassOnly && verifiedStacksAfterLastMutation.length > 0
        ? { verifiedStacks: verifiedStacksAfterLastMutation }
        : {}),
      ...(cleanPassOnly && passedVerifyCommandsAfterLastMutation.length > 0
        ? { passedVerifyCommands: passedVerifyCommandsAfterLastMutation }
        : {}),
      ...(cleanPassOnly && lastVerifyPassTs > 0 ? { lastVerifyPassTs } : {}),
      ...(cleanPassOnly && lastVerifyPassSummary !== undefined ? { lastVerifyPassSummary } : {}),
    };
    if (nonCodeCount > 0) {
      return {
        verdict: 'read_only',
        summary: `改 ${nonCodeCount} 数据/文档 · 无需编译验证`,
        mutatedSourceFiles: 0,
        mutatedNonCodeFiles: nonCodeCount,
        verificationScope: 'none',
        ...passMeta,
      };
    }
    return {
      verdict: 'read_only',
      summary: '',
      mutatedSourceFiles: 0,
      ...passMeta,
    };
  }

  const scopeAndNonCodeMeta = {
    verificationScope,
    ...(nonCodeCount > 0 ? { mutatedNonCodeFiles: nonCodeCount } : {}),
  };
  const topFiles = formatTopFileNames(mutatedSourceFiles);

  if (verifyFailedAfterPass && !hasUnrecoveredErrorLoop && lastVerifyFailSandboxBlocked) {
    const shortCmd =
      lastVerifyFailCommand !== undefined && lastVerifyFailCommand.length > 0
        ? clipText(lastVerifyFailCommand, 80)
        : undefined;
    return {
      verdict: 'unverified_mutation',
      sandboxBlocked: true,
      ...(shortCmd !== undefined ? { sandboxBlockedCommand: shortCmd } : {}),
      summary: `改 ${mutatedCount} 文件 · 校验因沙箱受限中断（待放行重跑）`,
      mutatedSourceFiles: mutatedCount,
      ...scopeAndNonCodeMeta,
      followUpPrompt:
        shortCmd !== undefined
          ? `本轮修改了 ${topFiles}，校验命令 \`${shortCmd}\` 因沙箱权限受限中断。请关闭沙箱限制后重新运行该校验命令，确认通过后再交付。`
          : `本轮修改了 ${topFiles}，末次校验因沙箱权限受限中断。请关闭沙箱限制后重新运行编译或测试校验，确认通过后再交付。`,
    };
  }

  if (verifyFailedAfterPass || hasUnrecoveredErrorLoop) {
    const isVerifyFail = verifyFailedAfterPass || lastVerifyFailOrder >= 0;
    const baseSummary = isVerifyFail
      ? `改 ${mutatedCount} 文件 · 末次校验仍失败`
      : `改 ${mutatedCount} 文件 · 错误循环未恢复`;
    const rawFailSummary = isVerifyFail
      ? lastVerifyFailSummary
      : (lastVerifyFailSummary ?? lastFinishedErrorSummary);
    let summary = baseSummary;
    if (rawFailSummary !== undefined) {
      const candidate = `${baseSummary}（${rawFailSummary}）`;
      if (candidate.length <= MAX_FAIL_SUMMARY_CHARS) {
        summary = candidate;
      }
    }
    const errHint =
      rawFailSummary === undefined ? '' : `（${clipText(rawFailSummary, 48)}）`;
    return {
      verdict: 'failing_exit',
      summary,
      mutatedSourceFiles: mutatedCount,
      ...scopeAndNonCodeMeta,
      followUpPrompt: isVerifyFail
        ? `本轮修改了 ${topFiles}，但末次校验仍处于失败状态${errHint}。请先定位并修复该报错，重新运行编译/测试确认全绿后再交付。`
        : `本轮修改了 ${topFiles}，但工具执行陷入未恢复的报错循环${errHint}。请先定位并解决该报错，再补跑编译/测试确认通过。`,
    };
  }

  if (passedAfterLastMutation) {
    const uncoveredStacks: TechStack[] = [];
    const uncoveredFiles: string[] = [];
    for (const [stack, mutatedOrder] of lastMutatedOrderByStack) {
      const stackPassOrder = Math.max(
        lastVerifyPassOrderByStack.get(stack) ?? -1,
        lastAllVerifyPassOrder,
      );
      if (stackPassOrder < mutatedOrder) {
        uncoveredStacks.push(stack);
        for (const file of mutatedFilesByStack.get(stack) ?? []) {
          if (!uncoveredFiles.includes(file)) {
            uncoveredFiles.push(file);
          }
        }
      }
    }

    if (uncoveredStacks.length > 0) {
      return {
        ...buildCrossStackUncoveredReceipt(
          mutatedCount,
          uncoveredStacks,
          uncoveredFiles,
          false,
          verifiedStacksAfterLastMutation,
        ),
        ...scopeAndNonCodeMeta,
      };
    }

    const detail = lastVerifyPassSummary ?? '末次改动后验证通过';
    return {
      verdict: 'verified_pass',
      summary: `改 ${mutatedCount} 文件 · ${detail}`,
      mutatedSourceFiles: mutatedCount,
      ...scopeAndNonCodeMeta,
      ...(verifiedStacksAfterLastMutation.length > 0
        ? { verifiedStacks: verifiedStacksAfterLastMutation }
        : {}),
      ...(passedVerifyCommandsAfterLastMutation.length > 0
        ? { passedVerifyCommands: passedVerifyCommandsAfterLastMutation }
        : {}),
      ...(lastVerifyPassTs > 0 ? { lastVerifyPassTs } : {}),
      ...(lastVerifyPassSummary !== undefined ? { lastVerifyPassSummary } : {}),
    };
  }

  if (lastVerifyPassOrder >= 0) {
    const afterFilesList =
      mutationsAfterLastPass.length > 0 ? mutationsAfterLastPass : mutatedSourceFiles;
    const afterCount = afterFilesList.length;
    const afterNames = formatTopFileNames(afterFilesList);
    return {
      verdict: 'unverified_mutation',
      summary: `改 ${mutatedCount} 文件 · 验证后又改 ${afterCount} 文件未重测`,
      mutatedSourceFiles: mutatedCount,
      ...scopeAndNonCodeMeta,
      followUpPrompt: `你刚才在校验通过后又修改了 ${afterNames}，尚未重新验证。请补跑对应的编译与测试检查确认通过后再交付。`,
    };
  }

  const unverifiedSummary =
    verificationScope === 'config'
      ? `改 ${mutatedCount} 构建/运行配置 · 建议验证生效`
      : `改 ${mutatedCount} 文件 · 末次改动后未跑编译/测试`;

  return {
    verdict: 'unverified_mutation',
    summary: unverifiedSummary,
    mutatedSourceFiles: mutatedCount,
    ...scopeAndNonCodeMeta,
    followUpPrompt: `你刚才修改了 ${topFiles}，但尚未运行任何编译或测试校验。请补跑对应验证确认无回归后再交付。`,
  };
}

// ---------------------------------------------------------------------------
// C. Explicit Scope Extraction & Matching
// ---------------------------------------------------------------------------

function sanitizePromptForScopeScan(userPrompt: string): string {
  return userPrompt
    .replace(/https?:\/\/[^\s"'`<>)\]]+/giu, ' ')
    .replace(/file:\/\/[^\s"'`<>)\]]+/giu, ' ')
    .replace(/(?:^|[\s(（])\/[a-z][a-z0-9_-]{1,24}(?![/.\w-])/gu, ' ');
}

function trimPunctuation(token: string): string {
  return token.replace(/^['"`(\[（【《]+|['"`),.;:!?，。；：！？\]）】》]+$/gu, '').trim();
}

function isRealSlashScope(token: string): boolean {
  if (token.length === 0 || isNoiseFilePath(token)) {
    return false;
  }
  const lowered = token.toLowerCase();
  if (PROSE_SLASH_PAIRS.has(lowered)) {
    return false;
  }
  // Pure numeric ratios like 45/45 or dates like 2026/12/01
  if (/^\d+(?:\/\d+)+$/u.test(token)) {
    return false;
  }
  // Ignore bare root slash or things like /dev/null
  if (token === '/' || lowered === '/dev/null') {
    return false;
  }
  // Exempt doc paths such as docs/README.md if exempt by filename
  if (isExemptDocOrConfigPath(token) && !token.endsWith('/')) {
    return false;
  }
  if (
    token.startsWith('~/') ||
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.endsWith('/')
  ) {
    return true;
  }
  const parts = token.split('/').filter((part) => part.length > 0);
  if (parts.length >= 3) {
    return true;
  }
  const first = (parts[0] ?? '').toLowerCase();
  const last = parts[parts.length - 1] ?? '';
  const lastExt = extensionOf(last).slice(1);
  if (CODE_FILE_EXTENSIONS.has(lastExt)) {
    return true;
  }
  if (KNOWN_SCOPE_ROOT_DIRS.has(first)) {
    return true;
  }
  if (first.includes('-') || first.includes('_') || first.includes('.')) {
    return true;
  }
  return false;
}

/**
 * Extracts explicit directory/file path scopes named in the user prompt.
 * Returns `[]` whenever the prompt specifies no concrete path or source file,
 * guaranteeing zero false-positive scope drift alarms on open-ended prompts.
 */
export function extractExplicitPromptScopes(userPrompt: string, cwd?: string): string[] {
  if (userPrompt.trim().length === 0) {
    return [];
  }
  const cleaned = sanitizePromptForScopeScan(userPrompt);
  const scopes: string[] = [];
  const addScope = (raw: string): void => {
    const token = trimPunctuation(raw).replace(/\\/gu, '/');
    if (token.length === 0 || isNoiseFilePath(token)) {
      return;
    }
    const resolved = cwd === undefined ? token : toScopeCanonical(token, cwd);
    if (!scopes.includes(resolved)) {
      scopes.push(resolved);
    }
  };

  // 1. Path segments containing `/` (absolute, ~/, relative, or directory/)
  const slashTokenRegex =
    /(?:^|[\s"'`(\[（【：:,，])((?:~\/|\/|\.{1,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._*-]*)+)/gu;
  let match: RegExpExecArray | null;
  while ((match = slashTokenRegex.exec(cleaned)) !== null) {
    const raw = trimPunctuation(match[1] ?? '');
    if (isRealSlashScope(raw)) {
      addScope(raw);
    }
  }

  // 2. Explicit standalone source filenames with known code/config extensions
  const fileTokenRegex =
    /(?:^|[\s"'`(\[（【：:,，])([A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10})(?=$|[\s"'`)\]）】,.，。；：:!?/])/gu;
  while ((match = fileTokenRegex.exec(cleaned)) !== null) {
    const raw = trimPunctuation(match[1] ?? '');
    if (raw.length === 0 || raw.includes('/')) {
      continue;
    }
    if (FRAMEWORK_PROSE_NAMES.has(raw)) {
      continue;
    }
    if (isExemptDocOrConfigPath(raw)) {
      continue;
    }
    const ext = extensionOf(raw).slice(1);
    if (!CODE_FILE_EXTENSIONS.has(ext)) {
      continue;
    }
    // Skip version-like tokens e.g. v1.1 or 1.2
    if (/^v?\d+(?:\.\d+)+$/iu.test(raw)) {
      continue;
    }
    // Avoid duplicating a basename already covered by a fuller path scope
    const alreadyCovered = scopes.some((scope) => basenameOf(scope) === raw);
    if (!alreadyCovered) {
      addScope(raw);
    }
  }

  return scopes;
}

function expandHomeToken(token: string, cwd?: string): string {
  if (!token.startsWith('~/')) {
    return token;
  }
  if (cwd !== undefined) {
    const homeMatch = /^(\/(?:Users|home)\/[^/]+)/u.exec(normalizeDir(cwd));
    if (homeMatch?.[1] !== undefined) {
      return `${homeMatch[1]}${token.slice(1)}`;
    }
  }
  return token;
}

function toScopeCanonical(token: string, cwd: string): string {
  const expanded = expandHomeToken(token, cwd);
  const normCwd = normalizeDir(cwd);
  const hasTrailingSlash = expanded.endsWith('/');
  const norm = normalizeDir(expanded);
  if (normCwd.length > 0 && (norm === normCwd || norm.startsWith(`${normCwd}/`))) {
    const rel = norm === normCwd ? '.' : norm.slice(normCwd.length + 1);
    return hasTrailingSlash && rel !== '.' ? `${rel}/` : rel;
  }
  return hasTrailingSlash ? `${norm}/` : norm;
}

// ---------------------------------------------------------------------------
// D. High-Precision Runtime Guardrails
// ---------------------------------------------------------------------------

/**
 * Evaluates live runtime guardrails in strict priority order:
 *   1. `stalled` (red, proactiveBanner: true)
 *   2. `error_loop` (red, proactiveBanner: true)
 *   3. `churn_while_failing` (amber, proactiveBanner: false)
 *   4. `unverified_burst` (amber, proactiveBanner: false)
 */
export function evaluateRuntimeGuardrails(
  input: RuntimeGuardrailInput,
): GuardrailAlert | undefined {
  // 1. stalled (red)
  if (input.stalledInfo !== undefined) {
    const stepLabel = nonEmptyText(input.stalledInfo.stepLabel);
    const reason =
      stepLabel === undefined ? '当前任务长时间无响应' : `当前步骤「${stepLabel}」长时间无响应`;
    const subject = stepLabel === undefined ? '当前任务' : `「${stepLabel}」`;
    return {
      code: 'stalled',
      severity: 'red',
      proactiveBanner: true,
      reason,
      steeringPrompt: `${subject}已长时间无响应，请先说明当前进展，或中止后缩小范围、换用更轻量的命令重试。`,
    };
  }

  // 2. error_loop (red)
  if (input.errorLoopInfo !== undefined) {
    const count = Math.max(2, Math.round(input.errorLoopInfo.count));
    const err = firstCleanErrorLine(input.errorLoopInfo.errorSummary);
    const shortErr = err === undefined ? '' : `：${clipText(err, 42)}`;
    return {
      code: 'error_loop',
      severity: 'red',
      proactiveBanner: true,
      reason: `同一报错连续重试 ${count} 次${shortErr}`,
      steeringPrompt: `你已经在同一个报错上连续重试了 ${count} 次${shortErr}。请停下来重新定位根因，换一种修复方案后再运行验证。`,
    };
  }

  // Chronological scan for churn_while_failing and unverified_burst
  const facts = sortFactsChronologically(input.facts);
  const callMap = new Map<string, { readonly fact: ActionStartedFact; readonly order: number }>();

  const sinceLastPass = new Map<string, number>();
  let verifyFailCountSinceLastPass = 0;
  const failingStacks = new Set<string>();
  let hasUnscopedFailure = false;
  let lastFailSnippet: string | undefined;
  let lastSourceMutationTs = 0;
  let lastSourceMutationOrder = -1;

  let unverifiedBurstFiles: string[] = [];

  for (let order = 0; order < facts.length; order += 1) {
    const fact = facts[order];
    if (fact === undefined) {
      continue;
    }
    if (fact.kind === 'action_started') {
      callMap.set(fact.callId, { fact, order });
      if (
        fact.category === 'mutate' &&
        fact.targetPath !== undefined &&
        classifyFilePath(fact.targetPath).countsForDefaultDeliveryGate
      ) {
        const normPath = toProjectRelativePath(fact.targetPath, input.cwd);
        lastSourceMutationTs = fact.ts;
        lastSourceMutationOrder = order;
        sinceLastPass.set(normPath, (sinceLastPass.get(normPath) ?? 0) + 1);
        if (!unverifiedBurstFiles.includes(normPath)) {
          unverifiedBurstFiles.push(normPath);
        }
      }
      continue;
    }

    if (fact.kind === 'action_finished') {
      const startedEntry = callMap.get(fact.callId);
      if (startedEntry === undefined) {
        continue;
      }
      const isVerifyRun =
        startedEntry.fact.category === 'verify' ||
        (startedEntry.fact.category === 'probe' &&
          isVerificationOutputFeature(fact.outputSummary ?? fact.errorSummary));
      if (!isVerifyRun) {
        continue;
      }
      const isFreshAfterMutations =
        lastSourceMutationOrder < 0 ||
        startedEntry.fact.ts > lastSourceMutationTs ||
        (startedEntry.fact.ts === lastSourceMutationTs &&
          startedEntry.order >= lastSourceMutationOrder);
      if (!isFreshAfterMutations) {
        continue;
      }
      // Any fresh verify run (pass or fail) resets blind burst editing
      unverifiedBurstFiles = [];
      const cmdStacks = detectVerifyCommandStacks(startedEntry.fact.command);
      if (!fact.isError) {
        if (cmdStacks === 'all') {
          failingStacks.clear();
          hasUnscopedFailure = false;
        } else if (cmdStacks.size > 0) {
          for (const stack of cmdStacks) {
            failingStacks.delete(stack);
          }
        } else {
          hasUnscopedFailure = false;
        }
        if (failingStacks.size === 0 && !hasUnscopedFailure) {
          sinceLastPass.clear();
          verifyFailCountSinceLastPass = 0;
          lastFailSnippet = undefined;
        }
      } else {
        if (cmdStacks === 'all' || cmdStacks.size === 0) {
          hasUnscopedFailure = true;
        } else {
          for (const stack of cmdStacks) {
            failingStacks.add(stack);
          }
        }
        verifyFailCountSinceLastPass += 1;
        lastFailSnippet = firstCleanErrorLine(fact.errorSummary ?? fact.outputSummary);
      }
    }
  }

  // 3. churn_while_failing (amber, quiet: proactiveBanner = false)
  if (verifyFailCountSinceLastPass >= CHURN_WHILE_FAILING_VERIFY_FAIL_THRESHOLD) {
    let worstFile: string | undefined;
    let worstCount = 0;
    for (const [filePath, count] of sinceLastPass) {
      if (count >= CHURN_WHILE_FAILING_MUTATION_THRESHOLD && count >= worstCount) {
        worstFile = filePath;
        worstCount = count;
      }
    }
    if (worstFile !== undefined) {
      const fileName = basenameOf(worstFile);
      const failHint =
        lastFailSnippet === undefined ? '' : `（最近报错：${clipText(lastFailSnippet, 42)}）`;
      return {
        code: 'churn_while_failing',
        severity: 'amber',
        proactiveBanner: false,
        reason: `${fileName} 已连续修改 ${worstCount} 次且近 ${verifyFailCountSinceLastPass} 轮校验仍未通过`,
        steeringPrompt: `文件 ${fileName} 已连续修改 ${worstCount} 次且近 ${verifyFailCountSinceLastPass} 轮校验仍未通过${failHint}。建议先梳理根因与最小修复路径后再继续修改。`,
      };
    }
  }

  // 4. unverified_burst (amber, quiet: proactiveBanner = false)
  if (unverifiedBurstFiles.length >= UNVERIFIED_BURST_THRESHOLD) {
    const count = unverifiedBurstFiles.length;
    const topFiles = formatTopFileNames(unverifiedBurstFiles, 3);
    return {
      code: 'unverified_burst',
      severity: 'amber',
      proactiveBanner: false,
      reason: `已连续修改 ${count} 个源码文件尚未运行校验`,
      steeringPrompt: `已经连续修改了 ${topFiles} 等 ${count} 个源码文件但尚未跑任何校验，建议先运行一次编译或测试确认无回归，再继续后续修改。`,
    };
  }

  return undefined;
}
