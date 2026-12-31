/**
 * AgentPulse pure Approval Decision Brief & Risk Analyzer (Layer 2).
 *
 * Strictly pure & 0-I/O: no Node modules, no adapters, no clocks, no LLMs.
 * Deterministically decomposes shell/non-shell tool approval requests into:
 *   - 3-tier risk classification (`low` / `medium` / `high`)
 *   - Concise Chinese headline, short risk factors, extracted targets, and highlight snippets
 *   - Security-gated `allowPattern` (only for safe, single-action low-risk commands)
 *   - Validated `denyRuleSuggestion` regex for 1-click persistent blocking
 *   - Bypass-proof `matchesAllowPattern` evaluation
 */

import {
  type ShellToken,
  SHELL_WRAPPER_BINS,
  extractCommandSubstitutions,
  extractShellRedirections,
  extractShellWrapperCommand,
  hasShellCommandSubstitution,
  parseGitCommandTokens,
  parseGitPushDetails,
  parseSubcommandSkippingFlags,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  tokenizeShellSegment,
  unwrapPrivilegeTokens,
} from './shell-command-utils.js';
import {
  SAFE_BUILD_CACHE_DIRS,
  SAFE_MKTEMP_SENTINEL,
  SAFE_TMPDIR_SENTINEL,
  isSafeExpandedTempPath,
} from './recursive-rm-guard.js';

export type ApprovalRiskLevel = 'low' | 'medium' | 'high';

export type ApprovalReversibility =
  | 'read_only'
  | 'reversible_snapshot'
  | 'reversible_local'
  | 'local_state_change'
  | 'irreversible_external';

export interface ApprovalAllowPattern {
  readonly pattern: string;
  readonly displayLabel: string;
}

export interface ApprovalDenyRuleSuggestion {
  readonly regexPattern: string;
  readonly displayLabel: string;
  readonly reason: string;
}

export interface ApprovalFileConflictHint {
  readonly filePath: string;
  readonly fileName: string;
  readonly conflictingAgents: readonly string[];
}

export interface ActivePeerMutation {
  readonly sessionId: string;
  readonly agentLabel: string;
  readonly isRunning: boolean;
  readonly mutatedFiles: readonly string[];
}

export interface ApprovalDecisionBrief {
  readonly riskLevel: ApprovalRiskLevel;
  readonly headline: string;
  readonly factors: readonly string[];
  readonly targets: readonly string[];
  readonly riskHighlights: readonly string[];
  readonly allowPattern?: ApprovalAllowPattern;
  readonly denyRuleSuggestion?: ApprovalDenyRuleSuggestion;
  readonly activeConflicts?: readonly ApprovalFileConflictHint[];
  readonly reversibility?: ApprovalReversibility;
  readonly reversibilityReason?: string;
}

export type ApprovalAuditOutcome =
  | 'allow'
  | 'always_allow'
  | 'auto_allow'
  | 'deny'
  | 'deny_and_rule'
  | 'policy_block'
  | 'policy_confirm'
  | 'fallback_native'
  | 'timeout';

export interface ApprovalAuditRecord {
  readonly id: string;
  readonly ts: number;
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly agentType: string;
  readonly projectName: string;
  readonly cwd: string;
  readonly toolName: string;
  readonly command?: string;
  readonly headline: string;
  readonly riskLevel: ApprovalRiskLevel;
  readonly outcome: ApprovalAuditOutcome;
  readonly policyRuleLabel?: string;
  readonly policyRuleSource?: string;
  readonly matchedPattern?: string;
  readonly ruleId?: string;
  readonly reason?: string;
  readonly diffFileCount?: number;
  readonly hasPrePushWarning?: boolean;
}

export interface SessionAlwaysAllowRuleSummary {
  readonly ruleKey: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly projectName: string;
  readonly toolName: string;
  readonly pattern: string;
  readonly displayLabel: string;
  readonly hitCount: number;
  readonly createdAt: number;
}

export type PolicyRuleScope = 'global' | 'private_project' | 'repo';

export interface PersistedCommandGuardSummary {
  readonly id: string;
  readonly scope: PolicyRuleScope;
  readonly filePath: string;
  readonly projectName?: string;
  readonly cwd?: string;
  readonly pattern: string;
  readonly action: 'deny' | 'confirm' | 'allow';
  readonly reason: string;
  readonly enabled: boolean;
  readonly excludeProjects?: readonly string[];
  readonly hitCount: number;
}

export interface PersistedCodeRuleSummary {
  readonly id: string;
  readonly scope: PolicyRuleScope;
  readonly filePath: string;
  readonly projectName?: string;
  readonly cwd?: string;
  readonly files: readonly string[];
  readonly exclude?: readonly string[];
  readonly forbidPattern?: string;
  readonly forbidImportsFrom?: readonly string[];
  readonly commentPolicy?: {
    readonly mode: 'off' | 'structured_only';
    readonly allowUrls?: boolean;
    readonly allowIssueRefs?: boolean;
    readonly issueRefPattern?: string;
    readonly allowLanguageDocLinks?: boolean;
    readonly allowDocstrings?: boolean;
    readonly scope?: 'added_lines_only' | 'whole_file';
  };
  readonly protectPath: boolean;
  readonly ignoreCommentLines: boolean;
  readonly severity: 'red' | 'amber';
  readonly reason: string;
  readonly fixHint?: string;
  readonly enabled: boolean;
  readonly source?: 'manual' | 'smartflow';
  readonly assetId?: string;
  readonly excludeProjects?: readonly string[];
  readonly hitCount: number;
}

export interface PersistedDeliveryContractSummary {
  readonly id: string;
  readonly scope: PolicyRuleScope;
  readonly filePath: string;
  readonly projectName?: string;
  readonly cwd?: string;
  readonly whenModified: readonly string[];
  readonly exclude?: readonly string[];
  readonly requireVerify: readonly string[];
  readonly label: string;
  readonly verifyHint: string;
  readonly enabled: boolean;
  readonly source?: 'manual' | 'smartflow';
  readonly assetId?: string;
  readonly excludeProjects?: readonly string[];
  readonly hitCount: number;
}

export interface ApprovalAuditSnapshot {
  readonly records: readonly ApprovalAuditRecord[];
  readonly activeRules: readonly SessionAlwaysAllowRuleSummary[];
  readonly persistedRules?: readonly PersistedCommandGuardSummary[];
  readonly persistedCodeRules?: readonly PersistedCodeRuleSummary[];
  readonly persistedDeliveryContracts?: readonly PersistedDeliveryContractSummary[];
  readonly globalPolicyPath?: string;
  readonly ts: number;
}

export interface ApprovalCommandHighlightSpan {
  readonly start: number;
  readonly end: number;
}

export interface AnalyzeApprovalInput {
  readonly toolName: string;
  readonly command?: string;
  readonly reason?: string;
  readonly cwd?: string;
  readonly targetPaths?: readonly string[];
  readonly requestSessionId?: string;
  readonly activePeerMutations?: readonly ActivePeerMutation[];
  readonly hasActiveWaveCheckpoint?: boolean;
}

// ============================================================================
// Internal Constants & Classification Tables
// ============================================================================

const SHELL_TOOL_NAMES = new Set([
  '',
  'bash',
  'shell',
  'run_command',
  'terminal',
  'execute_command',
  'exec_command',
  'sh',
  'zsh',
  'command',
]);

const READ_TOOL_NAMES = new Set([
  'read',
  'glob',
  'grep',
  'ls',
  'read_file',
  'list_dir',
]);

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'edit_file',
  'write_file',
  'write_to_file',
  'create_file',
  'apply_edits',
  'mcp_agy-fast_fast_apply_edits',
  'replace_file_content',
  'multi_replace_file_content',
  'replace_string_in_file',
  'str_replace',
  'str_replace_editor',
  'patch_file',
  'apply_patch',
]);

function isWriteToolName(normalizedTool: string): boolean {
  if (WRITE_TOOL_NAMES.has(normalizedTool)) {
    return true;
  }
  return /^mcp_[a-z0-9_-]*(?:apply_edits|edit_file|write_file|write_to_file|patch_file)$/.test(
    normalizedTool,
  );
}

const PROTECTED_RULE_PATH_RE =
  /(?:^|[/\s'"=])(?:\.agentpulse\/rules\.json|AGENTS\.md|CLAUDE\.md|\.claude\/settings(?:\.local)?\.json|\.cursor\/rules(?:\/|$)|guard-config\.json)(?:$|[/\s'"])/i;

function isProtectedRulePathText(text: string): boolean {
  return PROTECTED_RULE_PATH_RE.test(text);
}

const WEB_READ_TOOL_NAMES = new Set([
  'webfetch',
  'websearch',
]);

const EXIT_PLAN_TOOL_NAMES = new Set([
  'exitplanmode',
  'exit_plan_mode',
]);

const PIPE_EXEC_TARGETS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
]);

const PURE_READ_ONLY_CMDS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'find',
  'wc',
  'pwd',
  'echo',
  'printf',
  'stat',
  'tree',
  'jq',
  'which',
  'type',
  'whoami',
  'id',
  'date',
  'uname',
  'realpath',
  'dirname',
  'basename',
  'readlink',
  'file',
  'du',
  'df',
  'ps',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'less',
  'more',
  'true',
  'false',
]);

const ALLOWABLE_SINGLE_CMDS = new Set([
  'vitest',
  'jest',
  'pytest',
  'rg',
  'grep',
  'ls',
  'cat',
  'find',
  'head',
  'tail',
  'wc',
  'tree',
]);

const ALLOWABLE_NPX_TOOLS = new Set([
  'vitest',
  'jest',
  'tsc',
  'eslint',
  'prettier',
]);

const ALLOWABLE_GIT_SUBCMDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
]);

const GIT_MUTATION_SUBCMDS = new Set([
  'commit',
  'checkout',
  'switch',
  'merge',
  'rebase',
  'cherry-pick',
  'stash',
  'push',
  'add',
  'revert',
  'pull',
  'am',
  'apply',
  'reset',
  'clean',
  'tag',
  'restore',
  'rm',
  'mv',
]);

const GIT_READ_SUBCMDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'grep',
  'blame',
  'describe',
]);

const MAX_SHELL_UNWRAP_DEPTH = 3;

const DANGEROUS_GIT_CONFIG_KEYS = new Set([
  'core.fsmonitor',
  'core.hookspath',
  'core.sshcommand',
  'core.pager',
  'core.editor',
  'credential.helper',
]);

const GIT_CONFIG_WRITE_FLAGS = new Set([
  '--unset',
  '--unset-all',
  '--replace-all',
  '--add',
  '--remove-section',
  '--rename-section',
  '-e',
  '--edit',
]);

const GIT_CONFIG_READ_FLAGS = new Set([
  '--list',
  '-l',
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
]);

const GIT_CONFIG_VALUE_FLAGS = new Set([
  '-f',
  '--file',
  '--blob',
  '-t',
  '--type',
  '--default',
]);

const GIT_REMOTE_MUTATION_SUBCMDS = new Set([
  'add',
  'remove',
  'rm',
  'rename',
  'set-url',
  'set-head',
  'set-branches',
  'prune',
  'update',
]);

const GIT_PUSH_VALUE_FLAGS = new Set([
  '--repo',
  '-o',
  '--push-option',
  '--receive-pack',
  '--exec',
]);

const NPX_RUNNER_VALUE_FLAGS = new Set([
  '-p',
  '--package',
  '-c',
  '--call',
  '--cache',
  '--userconfig',
  '--registry',
  '--prefix',
]);

const NPX_RUNNER_BOOL_FLAGS = new Set([
  '-y',
  '--yes',
  '-n',
  '--no',
  '--no-install',
  '-q',
  '--quiet',
  '-s',
  '--silent',
  '--ignore-existing',
  '--prefer-offline',
  '--offline',
]);

const SAFE_SCRIPT_NAME_RE = /^(?:test|typecheck|build|lint|check|verify|format:check)(?:[:\-_].*)?$/i;

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[/\s'"=@])\.env(?:\.(?:local|prod|production|dev|development|staging|test))?(?:$|[/\s'"])/i,
  /(?:^|[/\s'"~])\.ssh(?!\/(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)\.pub(?:$|[/\s'"]))(?:$|[/\s'"])/i,
  /(?:^|[/\s'"~])\.aws(?:$|[/\s'"])/i,
  /(?:^|[/\s'"~])\.gnupg(?:$|[/\s'"])/i,
  /(?:^|[/\s'"~])(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?!\.pub)(?:$|[/\s'"])/i,
  /(?:^|[/\s'"~])(?:\.?credentials(?:\.json)?|\.netrc|\.npmrc|\.pypirc)(?:$|[/\s'"])/i,
  /(?:^|[\s'"=@])\/etc(?:\/|$|[\s'"])/,
  /(?:^|[\s'"=@])\/System(?:\/|$|[\s'"])/,
  /(?:^|[\s'"=@])\/usr\/local\/bin(?:\/|$|[\s'"])/,
];

const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i;

const TMP_MARKER_PREFIX = '/__VIGIL_TMPDIR__/';

const RISK_ORDER: Readonly<Record<ApprovalRiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
};

// ============================================================================
// Quote-Aware Shell Parsing & Path Normalization Helpers
// ============================================================================

type RawToken = ShellToken;

interface ParsedCommandResult {
  readonly risk: ApprovalRiskLevel;
  readonly factors: string[];
  readonly targets: string[];
  readonly highlights: string[];
  readonly hasTmpOperation: boolean;
  readonly testRunnerName?: string;
  readonly hasGitRead?: boolean;
  readonly headlineHint?: string;
  readonly outboundHeadlineHint?: string;
  readonly allowPattern?: ApprovalAllowPattern;
}

function maxRisk(a: ApprovalRiskLevel, b: ApprovalRiskLevel): ApprovalRiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

function splitStatements(command: string): string[] {
  return splitShellStatements(command);
}

function splitPipeSegments(statement: string): string[] {
  return splitShellPipeSegments(statement);
}

function tokenizeSegment(segment: string): RawToken[] {
  return tokenizeShellSegment(segment);
}

function posixDirnameForBrief(resolvedPath: string): string | undefined {
  if (resolvedPath.length === 0 || resolvedPath.includes('\0') || resolvedPath.includes('\n')) {
    return undefined;
  }
  if (resolvedPath.split('/').some((seg) => seg === '..')) {
    return undefined;
  }
  if (resolvedPath === SAFE_MKTEMP_SENTINEL) {
    return SAFE_TMPDIR_SENTINEL;
  }
  if (resolvedPath === SAFE_TMPDIR_SENTINEL) {
    return '/';
  }
  const stripped = resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/u, '') : resolvedPath;
  if (stripped === SAFE_MKTEMP_SENTINEL) {
    return SAFE_TMPDIR_SENTINEL;
  }
  if (stripped === SAFE_TMPDIR_SENTINEL) {
    return '/';
  }
  if (stripped === '/') {
    return '/';
  }
  const lastSlash = stripped.lastIndexOf('/');
  if (lastSlash < 0) return '.';
  if (lastSlash === 0) return '/';
  return stripped.slice(0, lastSlash);
}

function isSafeTempRootOrSubdirForBrief(resolved: string): boolean {
  if (
    resolved === '/tmp' ||
    resolved === '/tmp/' ||
    resolved === '/private/tmp' ||
    resolved === '/private/tmp/' ||
    resolved === '/var/tmp' ||
    resolved === '/var/tmp/' ||
    resolved === '/private/var/tmp' ||
    resolved === '/private/var/tmp/' ||
    resolved === SAFE_TMPDIR_SENTINEL ||
    resolved === `${SAFE_TMPDIR_SENTINEL}/`
  ) {
    return true;
  }
  return isSafeExpandedTempPath(resolved);
}

function evaluateSafeCommandSubForBrief(
  inner: string,
  vars: ReadonlyMap<string, string>,
  depth = 0,
): string | undefined {
  if (depth > 3) return undefined;
  const trimmed = inner.trim();
  if (trimmed.length === 0) return undefined;
  const stmts = splitStatements(trimmed);
  if (stmts.length !== 1) return undefined;
  const pipeSegs = splitPipeSegments(stmts[0]!);
  if (pipeSegs.length !== 1) return undefined;
  const tokens = tokenizeSegment(pipeSegs[0]!);
  if (tokens.length === 0) return undefined;
  const { cleanTokens } = extractRedirections(tokens);
  if (cleanTokens.length === 0) return undefined;

  const cmdBase = cmdBasename(cleanTokens[0]!.text);
  if (cmdBase === 'mktemp') {
    let hasTFlag = false;
    let explicitDir: string | undefined;
    const positionals: string[] = [];

    for (let i = 1; i < cleanTokens.length; i++) {
      const tok = cleanTokens[i]!;
      const val = expandVariables(tok.text, vars, depth + 1);
      if (/\$[A-Za-z_{]|\$\(|`/.test(val)) return undefined;

      if (!tok.wasQuoted && val === '--') {
        for (let j = i + 1; j < cleanTokens.length; j++) {
          const p = expandVariables(cleanTokens[j]!.text, vars, depth + 1);
          if (/\$[A-Za-z_{]|\$\(|`/.test(p)) return undefined;
          positionals.push(p);
        }
        break;
      }

      if (!tok.wasQuoted && val.startsWith('-') && val.length > 1) {
        if (
          val === '-d' ||
          val === '-q' ||
          val === '-u' ||
          val === '--directory' ||
          val === '--quiet' ||
          val === '--dry-run'
        ) {
          continue;
        }
        if (val === '-t') {
          hasTFlag = true;
          if (i + 1 < cleanTokens.length && !cleanTokens[i + 1]!.text.startsWith('-')) {
            const prefix = expandVariables(cleanTokens[i + 1]!.text, vars, depth + 1);
            if (/\$[A-Za-z_{]|\$\(|`/.test(prefix) || prefix.includes('/') || prefix.includes('..')) {
              return undefined;
            }
            i++;
          }
          continue;
        }
        if (val === '-p' || val === '--tmpdir') {
          if (i + 1 >= cleanTokens.length) return undefined;
          const dirVal = expandVariables(cleanTokens[i + 1]!.text, vars, depth + 1);
          if (/\$[A-Za-z_{]|\$\(|`/.test(dirVal)) return undefined;
          explicitDir = dirVal;
          i++;
          continue;
        }
        if (val.startsWith('--tmpdir=')) {
          explicitDir = val.slice('--tmpdir='.length);
          continue;
        }
        if (val.startsWith('--suffix=')) {
          const suf = val.slice('--suffix='.length);
          if (suf.includes('/') || suf.includes('..')) return undefined;
          continue;
        }
        if (val === '--suffix') {
          if (i + 1 >= cleanTokens.length) return undefined;
          const suf = expandVariables(cleanTokens[i + 1]!.text, vars, depth + 1);
          if (/\$[A-Za-z_{]|\$\(|`/.test(suf) || suf.includes('/') || suf.includes('..')) {
            return undefined;
          }
          i++;
          continue;
        }
        if (!val.startsWith('--') && /^-[dqu]+t?$/u.test(val)) {
          if (val.endsWith('t')) {
            hasTFlag = true;
            if (i + 1 < cleanTokens.length && !cleanTokens[i + 1]!.text.startsWith('-')) {
              const prefix = expandVariables(cleanTokens[i + 1]!.text, vars, depth + 1);
              if (/\$[A-Za-z_{]|\$\(|`/.test(prefix) || prefix.includes('/') || prefix.includes('..')) {
                return undefined;
              }
              i++;
            }
          }
          continue;
        }
        return undefined;
      }
      positionals.push(val);
    }

    if (explicitDir !== undefined && !isSafeTempRootOrSubdirForBrief(explicitDir)) {
      return undefined;
    }
    if (positionals.length > 1) return undefined;
    if (positionals.length === 1) {
      const tpl = positionals[0]!;
      if (tpl.includes('/')) {
        if (!isSafeExpandedTempPath(tpl)) return undefined;
      } else {
        if (!hasTFlag && explicitDir === undefined) return undefined;
        if (tpl === '.' || tpl === '..' || tpl.includes('..')) return undefined;
      }
    }
    return SAFE_MKTEMP_SENTINEL;
  }

  if (cmdBase === 'dirname') {
    let argIdx = 1;
    if (cleanTokens[argIdx] && !cleanTokens[argIdx]!.wasQuoted && cleanTokens[argIdx]!.text === '--') {
      argIdx++;
    }
    if (cleanTokens.length - argIdx !== 1) return undefined;
    const rawArg = cleanTokens[argIdx]!.text;
    const expanded = expandVariables(rawArg, vars, depth + 1);
    if (!expanded || /\$[A-Za-z_{]|\$\(|`/.test(expanded)) return undefined;
    return posixDirnameForBrief(expanded);
  }

  return undefined;
}

function resolveSafeCommandSubstitutionsInText(
  text: string,
  vars: ReadonlyMap<string, string>,
  depth = 0,
): string {
  if (depth > 3 || (!text.includes('$(') && !text.includes('`'))) {
    return text;
  }
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '$' && text[i + 1] === '(') {
      // Find matching ')' respecting quotes and nested $(...)
      let end = -1;
      let pDepth = 1;
      let quote: 'none' | 'single' | 'double' = 'none';
      for (let j = i + 2; j < text.length; j++) {
        const c = text[j]!;
        if (quote === 'single') {
          if (c === "'") quote = 'none';
          continue;
        }
        if (c === '\\') {
          j++;
          continue;
        }
        if (quote === 'double') {
          if (c === '"') quote = 'none';
          else if (c === '$' && text[j + 1] === '(') pDepth++;
          else if (c === ')') {
            pDepth--;
            if (pDepth === 0) {
              end = j;
              break;
            }
          }
          continue;
        }
        if (c === "'") quote = 'single';
        else if (c === '"') quote = 'double';
        else if (c === '(') pDepth++;
        else if (c === ')') {
          pDepth--;
          if (pDepth === 0) {
            end = j;
            break;
          }
        }
      }
      if (end > i + 1) {
        const inner = text.slice(i + 2, end);
        const evaluated = evaluateSafeCommandSubForBrief(inner, vars, depth + 1);
        if (evaluated !== undefined) {
          out += evaluated;
          i = end + 1;
          continue;
        }
        out += text.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (ch === '`') {
      let end = -1;
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '\\') {
          j++;
          continue;
        }
        if (text[j] === '`') {
          end = j;
          break;
        }
      }
      if (end > i) {
        const inner = text.slice(i + 1, end);
        const evaluated = evaluateSafeCommandSubForBrief(inner, vars, depth + 1);
        if (evaluated !== undefined) {
          out += evaluated;
          i = end + 1;
          continue;
        }
        out += text.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function hasOnlySafeTempSubstitutions(command: string): boolean {
  const tempVars = new Map<string, string>();
  const statements = splitStatements(command);
  let sawAnySub = false;
  for (const stmt of statements) {
    const pipeSegments = splitPipeSegments(stmt);
    for (const seg of pipeSegments) {
      const subs = extractCommandSubstitutions(seg);
      if (subs.length > 0) {
        sawAnySub = true;
        for (const sub of subs) {
          if (evaluateSafeCommandSubForBrief(sub, tempVars) === undefined) {
            return false;
          }
        }
      }
      const rawTokens = tokenizeSegment(seg);
      if (rawTokens.length === 0) continue;
      const { cleanTokens } = extractRedirections(rawTokens);
      stripHarmlessPrefixes(cleanTokens, tempVars, true);
    }
  }
  return sawAnySub;
}

function expandVariables(
  text: string,
  vars: ReadonlyMap<string, string>,
  depth = 0,
): string {
  const withVars = text
    .replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(%\/\*|%\/|:-?\/(?:private\/)?tmp\/?)?\}/g,
      (full, name: string, modifier: string | undefined) => {
        let val: string | undefined;
        if (vars.has(name)) {
          val = vars.get(name)!;
        } else if (name === 'TMPDIR') {
          val = SAFE_TMPDIR_SENTINEL;
        } else if (modifier !== undefined && /^:-?\/(?:private\/)?tmp\/?$/u.test(modifier)) {
          val = SAFE_TMPDIR_SENTINEL;
        } else {
          return full;
        }
        if (modifier === '%/') {
          return val.replace(/\/+$/u, '');
        }
        if (modifier === '%/*') {
          return posixDirnameForBrief(val) ?? full;
        }
        if (modifier !== undefined && /^:-?\/(?:private\/)?tmp\/?$/u.test(modifier)) {
          return val.length > 0 ? val : SAFE_TMPDIR_SENTINEL;
        }
        return val;
      },
    )
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, name: string) => {
      if (vars.has(name)) return vars.get(name)!;
      if (name === 'TMPDIR') return SAFE_TMPDIR_SENTINEL;
      return full;
    });
  return resolveSafeCommandSubstitutionsInText(withVars, vars, depth);
}

function normalizePosixPath(inputPath: string): string {
  const isAbs = inputPath.startsWith('/');
  const parts = inputPath.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }
  const joined = stack.join('/');
  return isAbs ? `/${joined}` : joined || '.';
}

function resolvePathForTmpCheck(rawTarget: string, currentCwd: string): string {
  const cleaned = rawTarget.trim().replace(/^['"]|['"]$/g, '');
  if (cleaned === '') return currentCwd;
  if (cleaned.startsWith('~/') || cleaned === '~') return cleaned;
  if (cleaned.startsWith('/')) return normalizePosixPath(cleaned);
  if (currentCwd.startsWith('/')) {
    return normalizePosixPath(`${currentCwd}/${cleaned}`);
  }
  return normalizePosixPath(cleaned);
}

/**
 * Returns true strictly when the resolved path is INSIDE an isolated temp directory
 * (`/tmp/...`, `/private/tmp/...`, `/var/tmp/...`, `/var/folders/<a>/<b>/T/...`,
 * `$TMPDIR/...`, `${TMPDIR:-/tmp}/...`, or `mktemp` sentinel), rejecting roots,
 * `..` traversal, and unresolved `$VAR` / command substitutions.
 */
function isStrictlyInsideTmp(
  rawTarget: string,
  currentCwd: string,
  vars: ReadonlyMap<string, string>,
): boolean {
  const expanded = expandVariables(rawTarget, vars).trim();
  if (!expanded) return false;
  // Unresolved variable expansion or command substitution could point anywhere
  if (/\$[A-Za-z_{]|\$\(|`/.test(expanded)) return false;
  if (expanded.split('/').some((s) => s === '..')) return false;

  if (isSafeExpandedTempPath(expanded)) {
    return true;
  }

  const resolved = resolvePathForTmpCheck(expanded, currentCwd);
  if (isSafeExpandedTempPath(resolved)) {
    return true;
  }
  if (resolved.startsWith(TMP_MARKER_PREFIX) && resolved.length > TMP_MARKER_PREFIX.length) {
    return !resolved.includes('..');
  }
  return false;
}

function formatDisplayTarget(raw: string, vars: ReadonlyMap<string, string>): string {
  const expanded = expandVariables(raw, vars)
    .replace(/^\/__VIGIL_TMPDIR__/, '$TMPDIR')
    .replace(SAFE_TMPDIR_SENTINEL, '$TMPDIR')
    .replace(SAFE_MKTEMP_SENTINEL, '$MKTEMP')
    .replace(/^['"]|['"]$/g, '')
    .trim();
  if (expanded.length <= 56) return expanded;
  const lastSlash = expanded.lastIndexOf('/');
  if (lastSlash > 0 && expanded.length - lastSlash < 36) {
    return `...${expanded.slice(lastSlash)}`;
  }
  return `${expanded.slice(0, 53)}...`;
}

const PROSE_FLAG_NAMES = new Set([
  '-m',
  '--message',
  '--body',
  '--title',
  '--notes',
  '--comment',
  '--description',
  '--prompt',
  '--summary',
]);

const PURE_SEARCH_BINS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack']);
const SEARCH_VALUE_FLAGS = new Set([
  '-A',
  '-B',
  '-C',
  '-m',
  '-g',
  '--glob',
  '-t',
  '--type',
  '--include',
  '--exclude',
  '--exclude-dir',
  '--label',
]);

function maskProseAndSearchArgs(
  bin: string,
  tokens: readonly RawToken[],
  vars: ReadonlyMap<string, string>,
): string {
  if (bin === 'echo' || bin === 'printf') {
    return tokens
      .map((t, i) => (i > 0 && t.wasQuoted ? '' : expandVariables(t.text, vars)))
      .join(' ');
  }
  if (PURE_SEARCH_BINS.has(bin)) {
    const kept: string[] = [];
    let hasExplicitPattern = false;
    let seenPositional = false;
    let afterDoubleDash = false;
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (i === 0) {
        kept.push(tok.text);
        continue;
      }
      if (!afterDoubleDash && tok.text === '--') {
        afterDoubleDash = true;
        kept.push(tok.text);
        continue;
      }
      if (!afterDoubleDash && tok.text.startsWith('-') && tok.text.length > 1) {
        if (tok.text === '-e' || tok.text === '--regexp') {
          hasExplicitPattern = true;
          i += 1;
          continue;
        }
        if (tok.text.startsWith('--regexp=') || (tok.text.startsWith('-e') && tok.text.length > 2)) {
          hasExplicitPattern = true;
          continue;
        }
        kept.push(tok.text);
        if (SEARCH_VALUE_FLAGS.has(tok.text) && i + 1 < tokens.length) {
          i += 1;
          kept.push(expandVariables(tokens[i]!.text, vars));
        }
        continue;
      }
      if (!hasExplicitPattern && !seenPositional) {
        seenPositional = true;
        continue;
      }
      kept.push(expandVariables(tok.text, vars));
    }
    return kept.join(' ');
  }
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const eqIdx = tok.text.indexOf('=');
    if (eqIdx > 0 && PROSE_FLAG_NAMES.has(tok.text.slice(0, eqIdx))) {
      kept.push(`${tok.text.slice(0, eqIdx + 1)}""`);
      continue;
    }
    kept.push(expandVariables(tok.text, vars));
    if (PROSE_FLAG_NAMES.has(tok.text) && i + 1 < tokens.length) {
      i += 1;
      kept.push('""');
    }
  }
  return kept.join(' ');
}

function maskSqlSingleQuotedLiterals(text: string): string {
  return text.replace(/'(?:''|[^'])*'/g, "''");
}

function isLocalhostHttpUrl(rawUrl: string): boolean {
  const cleaned = rawUrl.trim().replace(/^['"]|['"]$/g, '').replace(/^--?url=/i, '');
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i.test(cleaned);
}

function hasOnlyLocalhostHttpTargets(tokens: readonly RawToken[]): boolean {
  const urls: string[] = [];
  for (const tok of tokens) {
    const cleaned = tok.text.trim().replace(/^['"]|['"]$/g, '').replace(/^--?url=/i, '');
    if (/^https?:\/\//i.test(cleaned)) {
      urls.push(cleaned);
    }
  }
  return urls.length > 0 && urls.every((u) => isLocalhostHttpUrl(u));
}

function hasKubectlDryRun(argTexts: readonly string[]): boolean {
  for (const a of argTexts) {
    if (a === '--') break;
    if (a === '--dry-run' || a === '--dry-run=client' || a === '--dry-run=server' || a === '--dry-run=true') {
      return true;
    }
  }
  return false;
}

function hasGitPushDryRun(subArgTexts: readonly string[]): boolean {
  for (let i = 0; i < subArgTexts.length; i += 1) {
    const a = subArgTexts[i]!;
    if (a === '--') break;
    if (GIT_PUSH_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (a === '--dry-run' || (a.startsWith('-') && !a.startsWith('--') && a.includes('n'))) {
      return true;
    }
  }
  return false;
}

function hasGitPushForceFlag(subArgTexts: readonly string[], pushPosArgs: readonly string[]): boolean {
  if (pushPosArgs.some((a) => a.startsWith('+'))) return true;
  for (let i = 0; i < subArgTexts.length; i += 1) {
    const a = subArgTexts[i]!;
    if (a === '--') break;
    if (GIT_PUSH_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (
      a === '--force' ||
      a === '--force-with-lease' ||
      a === '--force-if-includes' ||
      (a.startsWith('-') && !a.startsWith('--') && a.includes('f'))
    ) {
      return true;
    }
  }
  return false;
}

function isSigKillArgs(argTexts: readonly string[]): boolean {
  for (let i = 0; i < argTexts.length; i += 1) {
    const a = argTexts[i]!;
    if (a === '-9' || a === '-SIGKILL' || a === '-KILL' || a === 'SIGKILL' || a === 'KILL' || a === '-s9') {
      return true;
    }
    if (a === '-s' || a === '--signal') {
      const next = argTexts[i + 1]?.toUpperCase();
      if (next === '9' || next === 'KILL' || next === 'SIGKILL') {
        return true;
      }
      i += 1;
      continue;
    }
    if (/^--signal=(?:9|(?:SIG)?KILL)$/i.test(a) || /^-s(?:9|(?:SIG)?KILL)$/i.test(a)) {
      return true;
    }
  }
  return false;
}

function isSensitivePathText(text: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(text));
}

function hasCommandSubstitution(command: string): boolean {
  return hasShellCommandSubstitution(command);
}

function extractRedirections(tokens: readonly RawToken[]) {
  return extractShellRedirections(tokens);
}

function isEnvAssignmentToken(token: RawToken): { readonly key: string; readonly value: string } | null {
  if (token.wasQuoted) return null;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token.text);
  if (!match) return null;
  return { key: match[1]!, value: match[2]! };
}

function stripHarmlessPrefixes(
  tokens: readonly RawToken[],
  vars: Map<string, string>,
  commitVars: boolean,
): { readonly tokens: readonly RawToken[]; readonly isPureAssignmentOrSet: boolean } {
  let idx = 0;
  const localAssigns: Array<{ key: string; value: string }> = [];

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const assign = isEnvAssignmentToken(tok);
    if (assign) {
      localAssigns.push(assign);
      idx++;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) {
    if (commitVars) {
      for (const a of localAssigns) {
        vars.set(a.key, expandVariables(a.value, vars));
      }
    }
    return { tokens: [], isPureAssignmentOrSet: true };
  }

  // Record inline env vars if any (for pure assignment, we already returned)
  for (const a of localAssigns) {
    vars.set(a.key, expandVariables(a.value, vars));
  }

  while (idx < tokens.length) {
    const cmd = tokens[idx]!.text;
    if (cmd === 'set') {
      // `set -e`, `set -euo pipefail`, `set +e`, etc.
      const rest = tokens.slice(idx + 1);
      if (rest.every((t) => /^[+-]/.test(t.text) || t.text === 'pipefail')) {
        return { tokens: [], isPureAssignmentOrSet: true };
      }
      break;
    }
    if (cmd === 'export') {
      const rest = tokens.slice(idx + 1);
      for (const r of rest) {
        const eq = isEnvAssignmentToken(r);
        if (eq) vars.set(eq.key, expandVariables(eq.value, vars));
      }
      return { tokens: [], isPureAssignmentOrSet: true };
    }
    if (cmd === 'time' || cmd === 'command' || cmd === 'nohup' || cmd === 'exec' || cmd === 'builtin') {
      idx++;
      continue;
    }
    if (cmd === 'env') {
      idx++;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        const t = tok.text;
        const eq = isEnvAssignmentToken(tok);
        if (eq) {
          vars.set(eq.key, expandVariables(eq.value, vars));
          idx++;
          continue;
        }
        if (
          (t === '-u' || t === '--unset' || t === '-C' || t === '--chdir' || t === '-S' || t === '--split-string') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (t.startsWith('-')) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (cmd === 'timeout') {
      idx++;
      while (idx < tokens.length && tokens[idx]!.text.startsWith('-')) {
        if ((tokens[idx]!.text === '-s' || tokens[idx]!.text === '-k') && idx + 1 < tokens.length) {
          idx += 2;
        } else {
          idx++;
        }
      }
      // Consume duration token (e.g. `30` or `10s`)
      if (idx < tokens.length && /^\d+[smhd]?$/i.test(tokens[idx]!.text)) {
        idx++;
      }
      continue;
    }
    break;
  }

  return { tokens: tokens.slice(idx), isPureAssignmentOrSet: false };
}

function cmdBasename(cmd: string): string {
  return shellCommandBasename(cmd);
}

function truncateHighlight(snippet: string): string {
  const trimmed = snippet.trim();
  return trimmed.length <= 120 ? trimmed : `${trimmed.slice(0, 117)}...`;
}

// ============================================================================
// Shell Command Segment Evaluator
// ============================================================================

interface SegmentEval {
  readonly risk: ApprovalRiskLevel;
  readonly factors: string[];
  readonly targets: string[];
  readonly highlight?: string;
  readonly isTmpOnlyMutation: boolean;
  readonly isSetupOnly: boolean;
  readonly testRunnerName?: string;
  readonly isGitRead?: boolean;
  readonly headlineHint?: string;
  readonly allowCandidate?: ApprovalAllowPattern;
  readonly containsForbiddenAllowBin: boolean;
}

function extractRmFlagsAndTargets(args: readonly RawToken[]): {
  readonly recursive: boolean;
  readonly force: boolean;
  readonly targets: readonly string[];
} {
  let recursive = false;
  let force = false;
  let endOfFlags = false;
  const targets: string[] = [];

  for (const tok of args) {
    const t = tok.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (t === '--recursive') recursive = true;
      else if (t === '--force') force = true;
      else if (!t.startsWith('--')) {
        if (/[rR]/.test(t)) recursive = true;
        if (/f/.test(t)) force = true;
      }
      continue;
    }
    targets.push(t);
  }
  return { recursive, force, targets };
}

function extractNonFlagArgs(args: readonly RawToken[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (const tok of args) {
    if (!endOfFlags && tok.text === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.text.startsWith('-') && tok.text.length > 1) {
      continue;
    }
    out.push(tok.text);
  }
  return out;
}

function inlineScriptExecutesStdin(inlineCode: string, isShell: boolean): boolean {
  if (inlineCode.length === 0) return false;
  if (
    /\b(?:exec|eval)\s*\(/u.test(inlineCode) &&
    /(?:stdin|\/dev\/stdin|readFileSync\s*\(\s*0|open\s*\(\s*0|input\s*\(|fileinput|ARGF)/iu.test(
      inlineCode,
    )
  ) {
    return true;
  }
  if (
    isShell &&
    ((/\b(?:eval|source)\b/u.test(inlineCode) &&
      /(?:\/dev\/stdin|\$\(\s*cat\b|`\s*cat\b|\bstdin\b)/iu.test(inlineCode)) ||
      /(?:^|[;&|\s])\.\s+\/dev\/stdin\b/u.test(inlineCode))
  ) {
    return true;
  }
  return false;
}

/**
 * Pure helper: checks whether a downstream pipe segment belonging to `PIPE_EXEC_TARGETS`
 * is actually executing stdin as a remote script (e.g. `sh`, `bash -s`, `python3`, `python3 -`),
 * as opposed to running an inline filter (`python3 -c "json.load(sys.stdin)"`, `python3 -m json.tool`)
 * or a local script file (`python3 scripts/process.py`) unless inline code explicitly `exec`/`eval`s stdin.
 */
function isPipeTargetExecutingStdinScript(
  bin: string,
  effectiveTokens: readonly RawToken[],
): boolean {
  if (!PIPE_EXEC_TARGETS.has(bin)) return false;
  const { cleanTokens } = extractRedirections(effectiveTokens);
  const args = cleanTokens.slice(1);
  const isShell = SHELL_WRAPPER_BINS.has(bin);

  let endOfOptions = false;
  let forcedStdin = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (!endOfOptions && t === '--') {
      endOfOptions = true;
      continue;
    }

    if (!endOfOptions && isShell && (t.startsWith('-') || t.startsWith('+')) && t !== '-') {
      if (t === '-c' || t === '--command') {
        return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', true);
      }
      if (t.startsWith('--command=')) {
        return inlineScriptExecutesStdin(t.slice('--command='.length), true);
      }
      if ((t.startsWith('-o') || t.startsWith('+o') || t.startsWith('-O') || t.startsWith('+O')) && t.length > 2) {
        continue;
      }
      if (t === '-o' || t === '+o' || t === '-O' || t === '+O') {
        i++;
        continue;
      }
      if (/^-[A-Za-z]+$/u.test(t)) {
        if (t.includes('c')) {
          return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', true);
        }
        if (t.includes('s')) forcedStdin = true;
      }
      continue;
    }

    if (!endOfOptions && !isShell && t.startsWith('-') && t !== '-') {
      if (bin === 'python' || bin === 'python3') {
        if (t === '-m' || t === '--module') return false;
        if (t === '-c') {
          return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', false);
        }
        if (t === '-W' || t === '-X' || t === '-Q' || t === '--check-hash-based-pycs') {
          i++;
          continue;
        }
        if (t.startsWith('-W') || t.startsWith('-X') || t.startsWith('-Q')) {
          continue;
        }
        if (/^-[A-Za-z]*m/u.test(t)) return false;
        if (/^-[A-Za-z]*c$/u.test(t)) {
          return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', false);
        }
        if (/^-[A-Za-z]*c.+/u.test(t)) {
          return inlineScriptExecutesStdin(t.slice(t.indexOf('c') + 1), false);
        }
        continue;
      }

      if (bin === 'node') {
        if (t === '-e' || t === '--eval' || t === '-p' || t === '--print') {
          return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', false);
        }
        if (t.startsWith('--eval=')) {
          return inlineScriptExecutesStdin(t.slice('--eval='.length), false);
        }
        if (t.startsWith('--print=')) {
          return inlineScriptExecutesStdin(t.slice('--print='.length), false);
        }
        if (
          t === '-r' ||
          t === '--require' ||
          t === '--import' ||
          t === '--loader' ||
          t === '--conditions' ||
          t === '-C' ||
          t === '--env-file' ||
          t === '--input-type' ||
          t === '--title' ||
          t === '--max-old-space-size'
        ) {
          i++;
          continue;
        }
        if (/^-[A-Za-z]*[ep]$/u.test(t)) {
          return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', false);
        }
        continue;
      }

      // ruby / perl
      if (t === '-m') return false;
      if (t === '-e' || t === '-E' || t === '--eval') {
        return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', false);
      }
      if (t.startsWith('--eval=')) {
        return inlineScriptExecutesStdin(t.slice('--eval='.length), false);
      }
      if (
        t === '-I' ||
        t === '-r' ||
        t === '-C' ||
        t === '-F' ||
        t === '-K' ||
        t === '-T' ||
        t === '-W' ||
        t === '-M' ||
        t === '-i' ||
        t === '-x'
      ) {
        i++;
        continue;
      }
      if (
        (t.startsWith('-I') ||
          t.startsWith('-r') ||
          t.startsWith('-C') ||
          t.startsWith('-F') ||
          t.startsWith('-K') ||
          t.startsWith('-T') ||
          t.startsWith('-W') ||
          t.startsWith('-M') ||
          t.startsWith('-i') ||
          t.startsWith('-x')) &&
        t.length > 2
      ) {
        continue;
      }
      if (/^-[A-Za-z]*[eE]$/u.test(t)) {
        return inlineScriptExecutesStdin(args[i + 1]?.text ?? '', false);
      }
      continue;
    }

    if (forcedStdin) return true;
    return t === '-';
  }

  return true;
}

function statementExecutesRemotePipeScript(
  pipeSegments: readonly string[],
  vars: Map<string, string>,
): boolean {
  if (pipeSegments.length < 2) return false;
  let hasRemoteFetch = false;
  let hasShellPipeTarget = false;
  for (let i = 0; i < pipeSegments.length; i++) {
    const segTokens = tokenizeSegment(pipeSegments[i]!);
    const { tokens: stripped } = stripHarmlessPrefixes(segTokens, vars, false);
    const { innerTokens } = unwrapPrivilegeTokens(stripped);
    const { tokens: effective } = stripHarmlessPrefixes(innerTokens, vars, false);
    if (effective.length === 0) continue;
    const bin = cmdBasename(effective[0]!.text);
    if (i < pipeSegments.length - 1 && (bin === 'curl' || bin === 'wget' || bin === 'mtcurl')) {
      hasRemoteFetch = true;
    }
    if (i > 0 && isPipeTargetExecutingStdinScript(bin, effective)) {
      hasShellPipeTarget = true;
    }
  }
  return hasRemoteFetch && hasShellPipeTarget;
}

function extractUrlTarget(tokens: readonly RawToken[]): string | undefined {
  for (const tok of tokens) {
    const cleaned = tok.text.trim().replace(/^['"]|['"]$/g, '');
    const m = /^(?:--?url=)?https?:\/\/([^/\s'"]+)([^\s'"]*)?/i.exec(cleaned);
    if (m) {
      const host = m[1]!;
      if (!host.includes('$')) return host;
    }
  }
  return undefined;
}

function isDangerousGitConfigKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return DANGEROUS_GIT_CONFIG_KEYS.has(lower) || lower.startsWith('alias.');
}

function classifyGitConfig(subArgs: readonly RawToken[]): {
  readonly kind: 'read_only' | 'mutate';
  readonly risk: ApprovalRiskLevel;
  readonly targets: readonly string[];
} {
  let hasWriteFlag = false;
  let hasReadFlag = false;
  let isGlobalOrSystem = false;
  const positionals: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < subArgs.length; i++) {
    const t = subArgs[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (t === '--global' || t === '--system') {
        isGlobalOrSystem = true;
      }
      if (GIT_CONFIG_WRITE_FLAGS.has(t)) {
        hasWriteFlag = true;
        continue;
      }
      if (GIT_CONFIG_READ_FLAGS.has(t)) {
        hasReadFlag = true;
        continue;
      }
      if (GIT_CONFIG_VALUE_FLAGS.has(t)) {
        if (i + 1 < subArgs.length) i++;
        continue;
      }
      continue;
    }
    positionals.push(t);
  }

  const firstPos = positionals[0] ?? '';
  if (
    firstPos === 'set' ||
    firstPos === 'unset' ||
    firstPos === 'remove-section' ||
    firstPos === 'rename-section' ||
    firstPos === 'edit'
  ) {
    hasWriteFlag = true;
  } else if (firstPos === 'list' || firstPos === 'get') {
    hasReadFlag = true;
  }

  if (!hasWriteFlag && (hasReadFlag || positionals.length === 1)) {
    return { kind: 'read_only', risk: 'low', targets: positionals.slice(0, 2) };
  }

  const hasDangerousKey = positionals.some((p) => isDangerousGitConfigKey(p));
  return {
    kind: 'mutate',
    risk: isGlobalOrSystem || hasDangerousKey ? 'high' : 'medium',
    targets: positionals.slice(0, 2),
  };
}

function classifyGitRemote(subArgs: readonly RawToken[]): {
  readonly kind: 'read_only' | 'mutate';
  readonly targets: readonly string[];
} {
  const positionals = extractNonFlagArgs(subArgs);
  const remoteSub = positionals[0] ?? '';
  if (remoteSub === '' || remoteSub === 'show' || remoteSub === 'get-url') {
    return { kind: 'read_only', targets: positionals.slice(0, 2) };
  }
  void GIT_REMOTE_MUTATION_SUBCMDS;
  return { kind: 'mutate', targets: positionals.slice(0, 2) };
}

function isMutatingLintOrFormat(toolBase: string, toolArgs: readonly RawToken[]): boolean {
  if (toolBase === 'eslint') {
    return toolArgs.some((a) => a.text === '--fix');
  }
  if (toolBase === 'prettier') {
    return toolArgs.some((a) => a.text === '--write' || a.text === '-w');
  }
  return false;
}

const AWK_BINS = new Set(['awk', 'gawk', 'mawk', 'nawk']);

const AWK_SEPARATE_VALUE_FLAGS = new Set([
  '-F',
  '-v',
  '-f',
  '-E',
  '-l',
  '--field-separator',
  '--assign',
  '--file',
  '--include',
  '--exec',
  '--load',
]);

interface AwkProgramAnalysis {
  readonly hasSystemCall: boolean;
  readonly hasPipeGetline: boolean;
  readonly hasOutputRedirect: boolean;
  readonly redirectTargets: readonly string[];
}

interface AwkCommandAnalysis {
  readonly hasInPlace: boolean;
  readonly hasSystemCall: boolean;
  readonly hasPipeGetline: boolean;
  readonly hasOutputRedirect: boolean;
  readonly isMutatingOrExec: boolean;
  readonly inputFiles: readonly string[];
  readonly writeTargets: readonly string[];
}

const AWK_REGEX_PRECEDING_WORDS = new Set([
  'if',
  'while',
  'print',
  'printf',
  'return',
  'for',
  'do',
  'else',
]);

function analyzeAwkProgram(program: string): AwkProgramAnalysis {
  let stripped = '';
  const strContents: string[] = [];
  let inString = false;
  let inComment = false;
  let inRegex = false;
  let inCharClass = false;
  let lastWord = '';
  let lastSigChar = '';

  for (let i = 0; i < program.length; i++) {
    const ch = program[i]!;

    if (inComment) {
      if (ch === '\n' || ch === '\r') {
        inComment = false;
        stripped += ch;
        lastSigChar = '\n';
        lastWord = '';
      }
      continue;
    }

    if (inString) {
      if (ch === '\\' && i + 1 < program.length) {
        strContents[strContents.length - 1] += ch + program[i + 1]!;
        i++;
        continue;
      }
      if (ch === '"') {
        inString = false;
        continue;
      }
      strContents[strContents.length - 1] += ch;
      continue;
    }

    if (inRegex) {
      if (ch === '\\' && i + 1 < program.length) {
        i++;
        continue;
      }
      if (ch === '[') {
        inCharClass = true;
        continue;
      }
      if (ch === ']' && inCharClass) {
        inCharClass = false;
        continue;
      }
      if (ch === '/' && !inCharClass) {
        inRegex = false;
        lastSigChar = ')';
        lastWord = '';
      }
      continue;
    }

    if (ch === '#') {
      inComment = true;
      continue;
    }

    if (ch === '"') {
      inString = true;
      const idx = strContents.length;
      strContents.push('');
      stripped += ` __STR_${idx}__ `;
      lastSigChar = '"';
      lastWord = '';
      continue;
    }

    if (ch === '/') {
      const prevIsValue =
        /[A-Za-z0-9_.)\]]/.test(lastSigChar) && !AWK_REGEX_PRECEDING_WORDS.has(lastWord);
      if (!prevIsValue) {
        inRegex = true;
        inCharClass = false;
        stripped += ' __RE__ ';
        continue;
      }
    }

    stripped += ch;
    if (/[A-Za-z0-9_]/.test(ch)) {
      lastWord += ch;
      lastSigChar = ch;
    } else if (!/\s/.test(ch)) {
      lastWord = '';
      lastSigChar = ch;
    }
  }

  const hasSystemCall = /\bsystem\s*\(/u.test(stripped);
  const hasPipeGetline = /\|&?\s*getline\b/u.test(stripped);
  const strippedWithoutOr = stripped.replace(/\|\|/g, '  ');
  const hasPipeOutput = /\|/u.test(strippedWithoutOr);

  let hasOutputRedirect = hasPipeOutput;
  const redirectTargets: string[] = [];
  let inPrintStmt = false;
  let printParenDepth = 0;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < stripped.length && /[A-Za-z0-9_]/.test(stripped[end]!)) end++;
      const word = stripped.slice(i, end);
      if (word === 'print' || word === 'printf') {
        inPrintStmt = true;
        printParenDepth = 0;
      }
      i = end - 1;
      continue;
    }

    if (inPrintStmt) {
      if (ch === '(') {
        printParenDepth++;
      } else if (ch === ')' && printParenDepth > 0) {
        printParenDepth--;
      } else if (printParenDepth === 0 && (ch === ';' || ch === '}' || ch === '\n' || ch === '\r')) {
        inPrintStmt = false;
      }
    }

    if (ch === '>' && stripped[i + 1] === '>') {
      hasOutputRedirect = true;
      const match = /^\s*__STR_(\d+)__/.exec(stripped.slice(i + 2));
      if (match) {
        const target = strContents[Number(match[1])];
        if (target) redirectTargets.push(target);
      }
      i++;
      continue;
    }

    if (
      ch === '>' &&
      stripped[i + 1] !== '=' &&
      stripped[i - 1] !== '<' &&
      inPrintStmt &&
      printParenDepth === 0
    ) {
      hasOutputRedirect = true;
      const match = /^\s*__STR_(\d+)__/.exec(stripped.slice(i + 1));
      if (match) {
        const target = strContents[Number(match[1])];
        if (target) redirectTargets.push(target);
      }
    }
  }

  return {
    hasSystemCall,
    hasPipeGetline,
    hasOutputRedirect,
    redirectTargets,
  };
}

function analyzeAwkCommand(args: readonly RawToken[]): AwkCommandAnalysis {
  let hasInPlace = false;
  let hasProgramFile = false;
  const positionals: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (
        t === '-f' ||
        t === '--file' ||
        t.startsWith('--file=') ||
        t === '-E' ||
        t === '--exec' ||
        t.startsWith('--exec=') ||
        (t.startsWith('-f') && t.length > 2) ||
        (t.startsWith('-E') && t.length > 2)
      ) {
        hasProgramFile = true;
      }
      if (t === '-i') {
        hasInPlace = true;
        const next = args[i + 1]?.text;
        if (next !== undefined && !next.startsWith('-') && !next.includes('{') && !next.includes(';')) {
          i++;
        }
        continue;
      }
      if (t.startsWith('-i') && t.length > 2) {
        hasInPlace = true;
        continue;
      }
      if (t === '--include' || t.startsWith('--include=')) {
        hasInPlace = true;
        if (t === '--include' && i + 1 < args.length) i++;
        continue;
      }
      if (t.startsWith('--') && t.includes('=')) {
        continue;
      }
      if (
        !t.startsWith('--') &&
        (t.startsWith('-F') ||
          t.startsWith('-v') ||
          t.startsWith('-f') ||
          t.startsWith('-E') ||
          t.startsWith('-l')) &&
        t.length > 2
      ) {
        continue;
      }
      if (AWK_SEPARATE_VALUE_FLAGS.has(t) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    positionals.push(t);
  }

  const program = !hasProgramFile && positionals.length > 0 ? positionals[0] : undefined;
  const inputFiles = !hasProgramFile && positionals.length > 0 ? positionals.slice(1) : positionals;
  const programInfo =
    program !== undefined
      ? analyzeAwkProgram(program)
      : {
          hasSystemCall: false,
          hasPipeGetline: false,
          hasOutputRedirect: false,
          redirectTargets: [],
        };

  const writeTargets: string[] = [];
  if (hasInPlace) {
    writeTargets.push(...inputFiles);
  }
  for (const rt of programInfo.redirectTargets) {
    if (!writeTargets.includes(rt)) {
      writeTargets.push(rt);
    }
  }

  return {
    hasInPlace,
    hasSystemCall: programInfo.hasSystemCall,
    hasPipeGetline: programInfo.hasPipeGetline,
    hasOutputRedirect: programInfo.hasOutputRedirect,
    isMutatingOrExec:
      hasInPlace ||
      programInfo.hasSystemCall ||
      programInfo.hasPipeGetline ||
      programInfo.hasOutputRedirect,
    inputFiles,
    writeTargets,
  };
}

function unwrapRunnerPackageTool(
  bin: string,
  args: readonly RawToken[],
): { readonly toolBase: string; readonly toolArgs: readonly RawToken[]; readonly allowNpxWildcard: boolean } | undefined {
  let idx = 0;
  let hadOverride = false;
  while (idx < args.length) {
    const t = args[idx]!.text;
    if (t === '--') {
      idx++;
      break;
    }
    if (NPX_RUNNER_VALUE_FLAGS.has(t)) {
      if (t === '-p' || t === '--package' || t === '-c' || t === '--call') {
        hadOverride = true;
      }
      idx += idx + 1 < args.length ? 2 : 1;
      continue;
    }
    if (
      t.startsWith('--package=') ||
      t.startsWith('--call=') ||
      t.startsWith('--cache=') ||
      t.startsWith('--userconfig=') ||
      t.startsWith('--registry=') ||
      t.startsWith('--prefix=')
    ) {
      if (t.startsWith('--package=') || t.startsWith('--call=')) {
        hadOverride = true;
      }
      idx++;
      continue;
    }
    if (NPX_RUNNER_BOOL_FLAGS.has(t) || t === '--shell-mode') {
      idx++;
      continue;
    }
    if (t.startsWith('-')) {
      idx++;
      continue;
    }
    break;
  }
  const tool = args[idx];
  if (!tool) return undefined;
  return {
    toolBase: cmdBasename(tool.text),
    toolArgs: args.slice(idx + 1),
    allowNpxWildcard: bin === 'npx' && !hadOverride,
  };
}

function evaluateSingleCommand(
  rawSegment: string,
  tokens: readonly RawToken[],
  currentCwd: string,
  vars: Map<string, string>,
  hasWriteRedirection: boolean,
  writeRedirTargets: readonly string[],
  depth = 0,
): SegmentEval {
  const rawCmd = tokens[0]!.text;
  const bin = cmdBasename(rawCmd);
  const args = tokens.slice(1);
  const argTexts = args.map((a) => a.text);
  const expandedFull = expandVariables(rawSegment, vars);

  const factors: string[] = [];
  const targets: string[] = [];
  let risk: ApprovalRiskLevel = 'low';
  let isTmpOnlyMutation = false;
  let testRunnerName: string | undefined;
  let isGitRead = false;
  let headlineHint: string | undefined;
  let allowCandidate: ApprovalAllowPattern | undefined;

  const containsForbiddenAllowBin =
    bin === 'rm' ||
    bin === 'chmod' ||
    bin === 'chown' ||
    bin === 'sudo' ||
    bin === 'su' ||
    bin === 'doas' ||
    bin === 'curl' ||
    bin === 'wget';

  // Sensitive path & destructive SQL checks on prose/search-masked surface
  const riskScanSurface = maskProseAndSearchArgs(bin, tokens, vars);
  if (isSensitivePathText(riskScanSurface)) {
    risk = maxRisk(risk, 'high');
    factors.push('敏感路径');
  }

  // Destructive SQL check on masked surface (also mask SQL string literals for DB CLIs)
  const sqlScanSurface = DB_CLI_BINS.has(bin)
    ? maskSqlSingleQuotedLiterals(riskScanSurface)
    : riskScanSurface;
  if (DESTRUCTIVE_SQL_RE.test(sqlScanSurface)) {
    risk = maxRisk(risk, 'high');
    factors.push('破坏性SQL');
    headlineHint = '执行破坏性数据库操作';
  }

  // Check write redirections (already filtered /dev/null and fd merges)
  if (hasWriteRedirection) {
    const allRedirInTmp =
      writeRedirTargets.length > 0 &&
      writeRedirTargets.every((t) => isStrictlyInsideTmp(t, currentCwd, vars));
    if (allRedirInTmp) {
      factors.push('仅限 /tmp');
      isTmpOnlyMutation = true;
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
    }
    for (const wt of writeRedirTargets) {
      const expandedWt = expandVariables(wt, vars);
      if (isSensitivePathText(expandedWt)) {
        risk = maxRisk(risk, 'high');
        if (!factors.includes('敏感路径')) {
          factors.push('敏感路径');
        }
      }
      targets.push(formatDisplayTarget(wt, vars));
    }
  }

  // 1. Privilege escalation (`sudo` / `doas` / `su`)
  if (bin === 'sudo' || bin === 'doas' || bin === 'su') {
    risk = 'high';
    factors.push('系统提权');
    const { innerTokens } = unwrapPrivilegeTokens(tokens);
    if (innerTokens.length > 0) {
      const inner = evaluateSingleCommand(
        innerTokens.map((t) => t.raw).join(' '),
        innerTokens,
        currentCwd,
        vars,
        false,
        [],
        depth,
      );
      factors.push(...inner.factors);
      targets.push(...inner.targets);
    }
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint: factors.includes('不可逆删除') ? '提权并递归删除目录' : '以管理员权限执行命令',
      containsForbiddenAllowBin: true,
    };
  }

  // 1b. Subshell wrappers (`sh -c`, `bash -lc`, `zsh -ec`, `dash -euo pipefail -c`, etc.)
  if (SHELL_WRAPPER_BINS.has(bin)) {
    const innerScript = extractShellWrapperCommand(tokens);
    if (innerScript !== undefined && depth < MAX_SHELL_UNWRAP_DEPTH) {
      const innerParsed = analyzeShellCommandInternal(innerScript, currentCwd, depth + 1);
      risk = maxRisk(risk, innerParsed.risk);
      factors.push(...innerParsed.factors);
      targets.push(...innerParsed.targets);
      if (!headlineHint && innerParsed.headlineHint) {
        headlineHint = innerParsed.headlineHint;
      }
      isTmpOnlyMutation =
        innerParsed.hasTmpOperation &&
        risk === 'low' &&
        (!hasWriteRedirection || isTmpOnlyMutation);
      testRunnerName = innerParsed.testRunnerName;
      isGitRead = innerParsed.hasGitRead ?? false;
      return {
        risk,
        factors,
        targets,
        highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
        isTmpOnlyMutation,
        isSetupOnly: false,
        testRunnerName,
        isGitRead,
        headlineHint,
        allowCandidate: undefined,
        containsForbiddenAllowBin: true,
      };
    }

    risk = maxRisk(risk, 'medium');
    factors.push('执行命令');
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint: `执行 ${bin} 命令`,
      allowCandidate: undefined,
      containsForbiddenAllowBin: true,
    };
  }

  // 2. `rm`
  if (bin === 'rm') {
    const { recursive, targets: rmTargets } = extractRmFlagsAndTargets(args);
    for (const rt of rmTargets) {
      targets.push(formatDisplayTarget(rt, vars));
    }
    const allInTmp =
      rmTargets.length > 0 &&
      rmTargets.every((t) => isStrictlyInsideTmp(t, currentCwd, vars));
    const allLocalBuildOrCache =
      rmTargets.length > 0 &&
      rmTargets.every((t) => isLocalBuildOrCacheDir(t, currentCwd, currentCwd, vars));
    const allSingleRegularWorkspaceFile =
      rmTargets.length > 0 &&
      rmTargets.every((t) => isSingleRegularWorkspaceFile(t, currentCwd, currentCwd, vars));

    if (allInTmp) {
      factors.push('仅限 /tmp');
      isTmpOnlyMutation = true;
    } else if (recursive && allLocalBuildOrCache) {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '清理本地构建/缓存目录';
    } else if (recursive && allSingleRegularWorkspaceFile) {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '删除工作区文件';
    } else if (recursive) {
      risk = maxRisk(risk, 'high');
      factors.push('不可逆删除');
      headlineHint = '递归删除工作区目录';
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '删除工作区文件';
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin: true,
    };
  }

  // 3. `git`
  if (bin === 'git') {
    const { subcommand: subcmd, subIdx, subArgs, hadHelpOrVersionBeforeSubcmd } =
      parseGitCommandTokens(tokens);
    const subArgTexts = subArgs.map((a) => a.text);

    if (hadHelpOrVersionBeforeSubcmd) {
      factors.push('纯只读');
      isGitRead = true;
    } else if (subcmd === 'push') {
      const pushDetails = parseGitPushDetails(subArgs);
      if (pushDetails.isDryRun) {
        factors.push('纯只读');
        isGitRead = true;
        headlineHint = '模拟推送代码到远端（dry-run）';
      } else if (pushDetails.isForce) {
        risk = maxRisk(risk, 'high');
        factors.push('强制推送');
        headlineHint = '强制推送代码到远端仓库';
      } else if (pushDetails.isDelete) {
        risk = maxRisk(risk, 'high');
        factors.push('删除远端分支');
        headlineHint = '删除远端 Git 分支或标签';
      } else if (pushDetails.isMirror) {
        risk = maxRisk(risk, 'high');
        factors.push('镜像推送');
        headlineHint = '镜像推送覆盖远端仓库';
      } else if (pushDetails.targetsProtectedBranch) {
        risk = maxRisk(risk, 'high');
        factors.push('推送受保护分支');
        headlineHint = '直接推送到受保护主分支';
      } else {
        risk = maxRisk(risk, 'medium');
        factors.push('Git 变更');
        headlineHint = '推送代码到远端仓库';
      }
      const pushTargets: string[] = [];
      if (pushDetails.remote) pushTargets.push(pushDetails.remote);
      pushTargets.push(...pushDetails.refspecs);
      targets.push(...pushTargets.slice(0, 2));
    } else if (subcmd === 'reset' && subArgTexts.includes('--hard')) {
      risk = maxRisk(risk, 'high');
      factors.push('丢弃本地变更');
      headlineHint = '不可逆丢弃本地 Git 变更';
      targets.push(...extractNonFlagArgs(subArgs).slice(0, 2));
    } else if (
      subcmd === 'clean' &&
      subArgTexts.some((a) => a === '--force' || (a.startsWith('-') && !a.startsWith('--') && a.includes('f')))
    ) {
      risk = maxRisk(risk, 'high');
      factors.push('丢弃本地变更');
      headlineHint = '强制清理未跟踪文件';
    } else if (subcmd === 'branch') {
      const isMutatingBranch = subArgTexts.some(
        (a) =>
          a === '-D' ||
          a === '-d' ||
          a === '--delete' ||
          a === '-m' ||
          a === '-M' ||
          a === '--move' ||
          a === '-c' ||
          a === '-C' ||
          a === '--copy',
      );
      if (isMutatingBranch) {
        risk = maxRisk(risk, 'medium');
        factors.push('Git 变更');
        headlineHint = '修改或删除 Git 分支';
      } else {
        factors.push('纯只读');
        isGitRead = true;
        if (subIdx === 1) {
          allowCandidate = { pattern: 'git branch *', displayLabel: 'git branch *' };
        }
      }
      targets.push(...extractNonFlagArgs(subArgs).slice(0, 2));
    } else if (subcmd === 'config') {
      const cfg = classifyGitConfig(subArgs);
      targets.push(...cfg.targets.map((t) => formatDisplayTarget(t, vars)));
      if (cfg.kind === 'read_only') {
        factors.push('纯只读');
        isGitRead = true;
      } else {
        risk = maxRisk(risk, cfg.risk);
        factors.push('Git 变更');
        headlineHint =
          cfg.risk === 'high' ? '修改全局或高危 Git 配置' : '修改 Git 仓库配置';
      }
    } else if (subcmd === 'remote') {
      const rem = classifyGitRemote(subArgs);
      targets.push(...rem.targets.map((t) => formatDisplayTarget(t, vars)));
      if (rem.kind === 'read_only') {
        factors.push('纯只读');
        isGitRead = true;
      } else {
        risk = maxRisk(risk, 'medium');
        factors.push('Git 变更');
        headlineHint = '修改 Git 远程仓库配置';
      }
    } else if (subcmd === 'restore') {
      let hasStaged = false;
      let hasWorktree = false;
      let afterDoubleDash = false;
      for (const a of subArgTexts) {
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && a.startsWith('-') && a.length > 1) {
          if (a === '--staged') hasStaged = true;
          else if (a === '--worktree') hasWorktree = true;
          else if (!a.startsWith('--')) {
            if (a.includes('S')) hasStaged = true;
            if (a.includes('W')) hasWorktree = true;
          }
        }
      }
      if (hasStaged && !hasWorktree) {
        risk = maxRisk(risk, 'medium');
        factors.push('Git 变更');
        headlineHint = '取消暂存文件变更';
      } else {
        risk = maxRisk(risk, 'high');
        factors.push('丢弃本地变更');
        headlineHint = '不可逆丢弃工作区改动';
      }
      targets.push(
        ...extractNonFlagArgsSkippingValues(subArgs, new Set(['-s', '--source'])).slice(0, 2),
      );
    } else if (subcmd === 'checkout') {
      const checkoutValueFlags = new Set([
        '-b',
        '-B',
        '--orphan',
        '--conflict',
        '--unified',
        '-U',
        '--inter-hunk-context',
        '--pathspec-from-file',
      ]);
      let hasForce = false;
      let afterDoubleDash = false;
      let hasPathAfterDoubleDash = false;
      for (let i = 0; i < subArgTexts.length; i++) {
        const a = subArgTexts[i]!;
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (afterDoubleDash) {
          if (a.length > 0) hasPathAfterDoubleDash = true;
          continue;
        }
        if (
          checkoutValueFlags.has(a) &&
          i + 1 < subArgTexts.length
        ) {
          i++;
          continue;
        }
        if (
          a.startsWith('-b') ||
          a.startsWith('-B') ||
          a.startsWith('-U') ||
          a.startsWith('--pathspec-from-file=') ||
          a.startsWith('--conflict=') ||
          a.startsWith('--unified=') ||
          a.startsWith('--inter-hunk-context=')
        ) {
          continue;
        }
        if (a === '--force' || (a.startsWith('-') && !a.startsWith('--') && a.includes('f'))) {
          hasForce = true;
        }
      }
      if (hasPathAfterDoubleDash || hasForce) {
        risk = maxRisk(risk, 'high');
        factors.push('丢弃本地变更');
        headlineHint = '覆盖或还原工作区文件';
      } else {
        risk = maxRisk(risk, 'medium');
        factors.push('Git 变更');
        headlineHint = '切换或创建 Git 分支';
      }
      targets.push(
        ...extractNonFlagArgsSkippingValues(subArgs, checkoutValueFlags).slice(0, 2),
      );
    } else if (GIT_MUTATION_SUBCMDS.has(subcmd)) {
      risk = maxRisk(risk, 'medium');
      factors.push('Git 变更');
      headlineHint = '执行 Git 仓库变更操作';
      targets.push(
        ...extractNonFlagArgsSkippingValues(
          subArgs,
          new Set(['-m', '--message', '-F', '--file', '-C', '-c', '--author', '--date', '-t', '--template']),
        ).slice(0, 2),
      );
    } else if (GIT_READ_SUBCMDS.has(subcmd)) {
      factors.push('纯只读');
      isGitRead = true;
      targets.push(...extractNonFlagArgs(subArgs).map((t) => formatDisplayTarget(t, vars)).slice(0, 2));
      if (subIdx === 1 && ALLOWABLE_GIT_SUBCMDS.has(subcmd) && !hasWriteRedirection) {
        allowCandidate = {
          pattern: `git ${subcmd} *`,
          displayLabel: `git ${subcmd} *`,
        };
      }
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('Git 变更');
    }

    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      isGitRead,
      headlineHint,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  // 4. `curl` / `wget` / `mtcurl`
  if (bin === 'curl' || bin === 'wget' || bin === 'mtcurl') {
    const urlTarget = extractUrlTarget(args);
    if (urlTarget) targets.push(urlTarget);
    const hasOutboundFlag = argTexts.some((a, idx) => {
      if (
        a === '-d' ||
        a === '--data' ||
        a === '--data-raw' ||
        a === '--data-binary' ||
        a === '--data-urlencode' ||
        a === '-F' ||
        a === '--form' ||
        a === '-T' ||
        a === '--upload-file' ||
        a === '--post-data' ||
        a === '--post-file'
      ) {
        return true;
      }
      if (/^-(?:d|F|T).+/.test(a) || /^--(?:data|form|upload-file)=/.test(a)) {
        return true;
      }
      if (a === '-X' || a === '--request') {
        const method = argTexts[idx + 1]?.toUpperCase();
        return method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH';
      }
      if (/^-X(POST|PUT|DELETE|PATCH)$/i.test(a) || /^--request=(POST|PUT|DELETE|PATCH)$/i.test(a)) {
        return true;
      }
      return false;
    });

    if (hasOutboundFlag) {
      if (hasOnlyLocalhostHttpTargets(args)) {
        risk = maxRisk(risk, 'medium');
        factors.push('本地接口');
        headlineHint = urlTarget ? `向本地接口 ${urlTarget} 发送请求` : '向本地服务发送请求';
      } else {
        risk = maxRisk(risk, 'high');
        factors.push('外发数据');
        headlineHint = urlTarget ? `向 ${urlTarget} 发送数据` : '向外部网络发送数据';
      }
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('访问网络');
      headlineHint = '访问外部网络资源';
    }

    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin: true,
    };
  }

  // 5. High-risk system/publish/cluster tools
  if (bin === 'chmod') {
    const is777 = argTexts.some((a) => /(?:^|,)0?777$/.test(a) || a === 'a+rwx' || a === '+s');
    if (is777) {
      risk = maxRisk(risk, 'high');
      factors.push('危险权限');
      headlineHint = '修改文件高危权限';
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '修改文件权限';
    }
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin: true,
    };
  }

  if (bin === 'chown') {
    risk = maxRisk(risk, 'high');
    factors.push('属主变更');
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint: '修改文件所有者',
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'dd' && argTexts.some((a) => a.startsWith('if=') || a.startsWith('of='))) {
    risk = maxRisk(risk, 'high');
    factors.push('底层写入');
    return {
      risk,
      factors,
      targets: argTexts.filter((a) => a.startsWith('of=')).slice(0, 2),
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint: '执行底层磁盘写入操作',
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'mkfs' || bin.startsWith('mkfs.')) {
    risk = maxRisk(risk, 'high');
    factors.push('格式化磁盘');
    return {
      risk,
      factors,
      targets: extractNonFlagArgs(args).slice(0, 2),
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint: '格式化文件系统',
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'kill' || bin === 'pkill' || bin === 'killall') {
    const isSigKill = isSigKillArgs(argTexts);
    if (isSigKill) {
      risk = maxRisk(risk, 'high');
      factors.push('强制杀进程');
      headlineHint = '强制终止运行中进程';
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('进程/容器');
      headlineHint = '控制本地进程';
    }
    targets.push(...extractNonFlagArgs(args).slice(0, 2));
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'kubectl') {
    const { subcommand: sub, positionals } = parseSubcommandSkippingFlags(
      args,
      KUBECTL_VALUE_FLAGS,
      KUBECTL_SHORT_ATTACHED_PREFIXES,
    );
    if (KUBECTL_MUTATING_SUBCMDS.has(sub) && hasKubectlDryRun(argTexts)) {
      factors.push('纯只读');
      headlineHint = '模拟校验 Kubernetes 配置（dry-run）';
    } else if (KUBECTL_MUTATING_SUBCMDS.has(sub)) {
      risk = maxRisk(risk, 'high');
      factors.push('集群变更');
      headlineHint = '变更 Kubernetes 集群资源';
    } else if (KUBECTL_READ_SUBCMDS.has(sub)) {
      factors.push('纯只读');
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('进程/容器');
    }
    targets.push(...positionals.slice(0, 2));
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'docker' || bin === 'docker-compose' || bin === 'podman') {
    const { subcommand: sub, positionals } = parseSubcommandSkippingFlags(
      args,
      DOCKER_GLOBAL_VALUE_FLAGS,
    );
    if (sub === 'push') {
      risk = maxRisk(risk, 'high');
      factors.push('推送镜像');
      headlineHint = '推送容器镜像到远端';
    } else if (sub === 'ps' || sub === 'images' || sub === 'logs' || sub === 'inspect') {
      factors.push('纯只读');
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('进程/容器');
      headlineHint = '控制本地容器状态';
    }
    targets.push(...positionals.slice(0, 2));
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  // 6. Package managers / test / build runners (`npm`, `pnpm`, `yarn`, `bun`, `npx`, `swift`, `cargo`, `go`, `pip`, `brew`)
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    const sub = argTexts[0] ?? '';
    const subBase = cmdBasename(sub);
    if ((sub === 'dlx' || sub === 'exec') && args.length > 1) {
      const unwrapped = unwrapRunnerPackageTool(bin, args.slice(1));
      if (unwrapped && (unwrapped.toolBase === 'eslint' || unwrapped.toolBase === 'prettier')) {
        if (isMutatingLintOrFormat(unwrapped.toolBase, unwrapped.toolArgs)) {
          risk = maxRisk(risk, 'medium');
          factors.push('修改工作区');
          headlineHint =
            unwrapped.toolBase === 'prettier' ? '格式化并修改工作区文件' : '自动修复代码格式或 Lint 问题';
          targets.push(
            ...extractNonFlagArgs(unwrapped.toolArgs)
              .slice(0, 2)
              .map((t) => formatDisplayTarget(t, vars)),
          );
        } else {
          factors.push('测试与校验');
          testRunnerName = unwrapped.toolBase;
          targets.push(
            ...extractNonFlagArgs(unwrapped.toolArgs)
              .slice(0, 2)
              .map((t) => formatDisplayTarget(t, vars)),
          );
        }
        return {
          risk,
          factors,
          targets,
          highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
          isTmpOnlyMutation,
          isSetupOnly: false,
          testRunnerName,
          headlineHint,
          allowCandidate: undefined,
          containsForbiddenAllowBin,
        };
      }
    }
    if ((bin === 'yarn' || bin === 'pnpm' || bin === 'bun') && (subBase === 'eslint' || subBase === 'prettier')) {
      const toolArgs = args.slice(1);
      if (isMutatingLintOrFormat(subBase, toolArgs)) {
        risk = maxRisk(risk, 'medium');
        factors.push('修改工作区');
        headlineHint =
          subBase === 'prettier' ? '格式化并修改工作区文件' : '自动修复代码格式或 Lint 问题';
      } else {
        factors.push('测试与校验');
        testRunnerName = subBase;
      }
      targets.push(...extractNonFlagArgs(toolArgs).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
      return {
        risk,
        factors,
        targets,
        highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
        isTmpOnlyMutation,
        isSetupOnly: false,
        testRunnerName,
        headlineHint,
        allowCandidate: undefined,
        containsForbiddenAllowBin,
      };
    }
    if (sub === 'publish') {
      if (argTexts.includes('--dry-run')) {
        factors.push('纯只读');
        headlineHint = '模拟发布包（dry-run）';
      } else {
        risk = maxRisk(risk, 'high');
        factors.push('发布制品');
        headlineHint = '发布包到公共仓库';
      }
    } else if (
      sub === 'install' ||
      sub === 'i' ||
      sub === 'add' ||
      sub === 'uninstall' ||
      sub === 'remove' ||
      sub === 'rm' ||
      sub === 'update' ||
      sub === 'upgrade' ||
      sub === 'ci'
    ) {
      risk = maxRisk(risk, 'medium');
      factors.push('依赖变更');
      headlineHint = '安装或更新项目依赖';
      targets.push(...extractNonFlagArgs(args.slice(1)).slice(0, 2));
    } else if (sub === 'test' || sub === 't') {
      factors.push('测试与校验');
      testRunnerName = `${bin} test`;
      if (!hasWriteRedirection) {
        allowCandidate = { pattern: `${bin} test *`, displayLabel: `${bin} test *` };
      }
    } else if (sub === 'run' && argTexts[1]) {
      const script = argTexts[1]!;
      if (SAFE_SCRIPT_NAME_RE.test(script)) {
        factors.push('测试与校验');
        testRunnerName = script;
        targets.push(script);
        if (!hasWriteRedirection) {
          allowCandidate = {
            pattern: `${bin} run ${script} *`,
            displayLabel: `${bin} run ${script} *`,
          };
        }
      } else {
        risk = maxRisk(risk, 'medium');
        factors.push('执行脚本');
        targets.push(script);
      }
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('执行脚本');
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      testRunnerName,
      headlineHint,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'npx' || bin === 'bunx') {
    const unwrapped = unwrapRunnerPackageTool(bin, args);
    const toolBase = unwrapped?.toolBase ?? '';
    const toolArgs = unwrapped?.toolArgs ?? [];
    if (ALLOWABLE_NPX_TOOLS.has(toolBase)) {
      if (isMutatingLintOrFormat(toolBase, toolArgs)) {
        risk = maxRisk(risk, 'medium');
        factors.push('修改工作区');
        headlineHint =
          toolBase === 'prettier' ? '格式化并修改工作区文件' : '自动修复代码格式或 Lint 问题';
        targets.push(...extractNonFlagArgs(toolArgs).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
        allowCandidate = undefined;
      } else {
        factors.push('测试与校验');
        testRunnerName = toolBase;
        targets.push(...extractNonFlagArgs(toolArgs).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
        if (unwrapped?.allowNpxWildcard && !hasWriteRedirection) {
          allowCandidate = {
            pattern: `npx ${toolBase} *`,
            displayLabel: `npx ${toolBase} *`,
          };
        }
      }
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('执行脚本');
      if (toolBase) targets.push(toolBase);
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      testRunnerName,
      headlineHint,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'swift' || bin === 'cargo' || bin === 'go') {
    const sub = argTexts[0] ?? '';
    const isSafeSub =
      (bin === 'swift' && (sub === 'test' || sub === 'build')) ||
      (bin === 'cargo' && (sub === 'test' || sub === 'check' || sub === 'build')) ||
      (bin === 'go' && (sub === 'test' || sub === 'check' || sub === 'build' || sub === 'vet'));
    if (isSafeSub) {
      factors.push('测试与校验');
      testRunnerName = `${bin} ${sub}`;
      targets.push(...extractNonFlagArgs(args.slice(1)).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
      if (!hasWriteRedirection && !(bin === 'go' && sub === 'vet')) {
        allowCandidate = {
          pattern: `${bin} ${sub} *`,
          displayLabel: `${bin} ${sub} *`,
        };
      }
    } else if (bin === 'cargo' && sub === 'publish') {
      risk = maxRisk(risk, 'high');
      factors.push('发布制品');
      headlineHint = '发布 Rust Crate';
    } else if (bin === 'cargo' && (sub === 'add' || sub === 'remove' || sub === 'update')) {
      risk = maxRisk(risk, 'medium');
      factors.push('依赖变更');
      headlineHint = '更新 Rust 依赖';
      targets.push(...extractNonFlagArgs(args.slice(1)).slice(0, 2));
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('执行命令');
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      testRunnerName,
      headlineHint,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'pip' || bin === 'pip3' || bin === 'brew') {
    const sub = argTexts[0] ?? '';
    if (sub === 'install' || sub === 'uninstall' || sub === 'upgrade' || sub === 'reinstall') {
      risk = maxRisk(risk, 'medium');
      factors.push('依赖变更');
      headlineHint = '安装或更新系统/包依赖';
      targets.push(...extractNonFlagArgs(args.slice(1)).slice(0, 2));
    } else if (sub === 'list' || sub === 'show' || sub === 'info' || sub === 'search' || sub === 'freeze') {
      factors.push('纯只读');
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('执行命令');
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  if (
    bin === 'vitest' ||
    bin === 'jest' ||
    bin === 'pytest' ||
    bin === 'tsc' ||
    bin === 'eslint' ||
    bin === 'prettier'
  ) {
    if (isMutatingLintOrFormat(bin, args)) {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = bin === 'prettier' ? '格式化并修改工作区文件' : '自动修复代码格式或 Lint 问题';
    } else {
      factors.push('测试与校验');
      testRunnerName = bin;
      if (ALLOWABLE_SINGLE_CMDS.has(bin) && !hasWriteRedirection) {
        allowCandidate = { pattern: `${bin} *`, displayLabel: `${bin} *` };
      }
    }
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      testRunnerName,
      headlineHint,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  // 7. Network commands (`gh`, `ssh`, `scp`, `sftp`)
  if (bin === 'gh') {
    const { positionals } = parseSubcommandSkippingFlags(
      args,
      GH_GLOBAL_VALUE_FLAGS,
      GH_SHORT_ATTACHED_PREFIXES,
    );
    const sub1 = positionals[0] ?? '';
    const sub2 = positionals[1] ?? '';
    const isRemoteWrite =
      (sub1 === 'pr' &&
        ['create', 'merge', 'close', 'comment', 'edit', 'ready', 'reopen'].includes(sub2)) ||
      ((sub1 === 'release' || sub1 === 'issue') &&
        sub2 !== '' &&
        !['list', 'view', 'status'].includes(sub2)) ||
      (sub1 === 'repo' && ['delete', 'archive', 'rename', 'create', 'fork'].includes(sub2)) ||
      (sub1 === 'workflow' && ['run', 'enable', 'disable'].includes(sub2)) ||
      (sub1 === 'api' && hasMutatingHttpFlags('gh', argTexts));
    const isReadOnlyGh =
      ['list', 'view', 'status', 'diff', 'checks'].includes(sub2) ||
      sub1 === 'status' ||
      (sub1 === 'auth' && sub2 === 'status') ||
      (sub1 === 'api' && !hasMutatingHttpFlags('gh', argTexts));

    if (isRemoteWrite) {
      risk = maxRisk(risk, 'high');
      factors.push('远端变更');
      headlineHint = '变更远端 GitHub 仓库或 PR';
    } else if (isReadOnlyGh) {
      factors.push('访问网络');
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('访问网络');
      headlineHint = '访问外部网络或远端主机';
    }
    targets.push(...positionals.slice(0, 3).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin: true,
    };
  }

  if (bin === 'ssh' || bin === 'scp' || bin === 'sftp') {
    risk = maxRisk(risk, 'medium');
    factors.push('访问网络');
    headlineHint = '访问外部网络或远端主机';
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  // 8. File mutation commands (`cp`, `mv`, `mkdir`, `touch`, `ln`, `tee`, `patch`, `sed`)
  if (bin === 'cp' || bin === 'mv' || bin === 'mkdir' || bin === 'touch' || bin === 'ln' || bin === 'tee') {
    const fileArgs = extractNonFlagArgs(args);
    for (const fa of fileArgs) {
      targets.push(formatDisplayTarget(fa, vars));
    }

    let allTargetsSafeInTmp = false;
    if (fileArgs.length > 0) {
      if (bin === 'cp') {
        // For `cp`, destination (last arg) determines where mutation lands
        const dest = fileArgs[fileArgs.length - 1]!;
        allTargetsSafeInTmp = isStrictlyInsideTmp(dest, currentCwd, vars);
      } else if (bin === 'mv') {
        // For `mv`, both source and destination must be inside /tmp
        allTargetsSafeInTmp = fileArgs.every((f) => isStrictlyInsideTmp(f, currentCwd, vars));
      } else {
        allTargetsSafeInTmp = fileArgs.every((f) => isStrictlyInsideTmp(f, currentCwd, vars));
      }
    }

    if (allTargetsSafeInTmp) {
      factors.push('仅限 /tmp');
      isTmpOnlyMutation = true;
    } else {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '修改工作区文件';
    }

    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'sed') {
    const isInPlace = argTexts.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place');
    if (isInPlace) {
      const fileArgs = extractNonFlagArgs(args).slice(1);
      const allInTmp =
        fileArgs.length > 0 && fileArgs.every((f) => isStrictlyInsideTmp(f, currentCwd, vars));
      if (allInTmp) {
        factors.push('仅限 /tmp');
        isTmpOnlyMutation = true;
      } else {
        risk = maxRisk(risk, 'medium');
        factors.push('修改工作区');
        headlineHint = '原地修改文件内容';
      }
      targets.push(...fileArgs.slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    } else {
      factors.push('纯只读');
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  if (bin === 'patch') {
    risk = maxRisk(risk, 'medium');
    factors.push('修改工作区');
    headlineHint = '应用补丁修改工作区';
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    return {
      risk,
      factors,
      targets,
      highlight: truncateHighlight(rawSegment),
      isTmpOnlyMutation: false,
      isSetupOnly: false,
      headlineHint,
      containsForbiddenAllowBin,
    };
  }

  // 9. `find`: guard against `-delete` or `-exec`
  if (bin === 'find') {
    const hasDelete = argTexts.includes('-delete');
    const hasExec = argTexts.some((a) => a === '-exec' || a === '-execdir' || a === '-ok');
    const searchPaths = extractNonFlagArgs(args).filter((a) => !a.startsWith('(') && a !== '!');
    targets.push(...searchPaths.slice(0, 2).map((t) => formatDisplayTarget(t, vars)));

    if (hasDelete) {
      const allInTmp =
        searchPaths.length > 0 && searchPaths.every((p) => isStrictlyInsideTmp(p, currentCwd, vars));
      if (allInTmp) {
        factors.push('仅限 /tmp');
        isTmpOnlyMutation = true;
      } else {
        risk = maxRisk(risk, 'high');
        factors.push('不可逆删除');
        headlineHint = '查找并删除工作区文件';
      }
    } else if (hasExec) {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '批量执行查找命令';
    } else {
      factors.push('纯只读');
      if (!hasWriteRedirection) {
        allowCandidate = { pattern: 'find *', displayLabel: 'find *' };
      }
    }

    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      headlineHint,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  if (AWK_BINS.has(bin)) {
    const awkInfo = analyzeAwkCommand(args);
    const displayTargets =
      awkInfo.writeTargets.length > 0 ? awkInfo.writeTargets : awkInfo.inputFiles;
    targets.push(...displayTargets.slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    for (const rt of awkInfo.writeTargets) {
      if (isSensitivePathText(expandVariables(rt, vars))) {
        risk = maxRisk(risk, 'high');
        if (!factors.includes('敏感路径')) factors.push('敏感路径');
      }
    }

    if (awkInfo.hasSystemCall) {
      risk = maxRisk(risk, 'high');
      factors.push('执行系统命令');
      headlineHint = '在 awk 中执行外部系统命令';
    } else if (awkInfo.hasInPlace || awkInfo.hasOutputRedirect) {
      risk = maxRisk(risk, 'medium');
      factors.push('修改工作区');
      headlineHint = '原地修改或重定向写入文件';
    } else if (awkInfo.hasPipeGetline) {
      risk = maxRisk(risk, 'medium');
      factors.push('执行命令');
      headlineHint = '通过管道执行外部命令';
    } else {
      factors.push('纯只读');
    }

    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation: awkInfo.isMutatingOrExec ? false : isTmpOnlyMutation,
      isSetupOnly: false,
      headlineHint,
      allowCandidate: undefined,
      containsForbiddenAllowBin: containsForbiddenAllowBin || awkInfo.isMutatingOrExec,
    };
  }

  // 10. Pure read-only commands
  if (PURE_READ_ONLY_CMDS.has(bin)) {
    factors.push('纯只读');
    targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
    if (ALLOWABLE_SINGLE_CMDS.has(bin) && !hasWriteRedirection) {
      allowCandidate = { pattern: `${bin} *`, displayLabel: `${bin} *` };
    }
    return {
      risk,
      factors,
      targets,
      highlight: risk !== 'low' ? truncateHighlight(rawSegment) : undefined,
      isTmpOnlyMutation,
      isSetupOnly: false,
      allowCandidate: risk === 'low' ? allowCandidate : undefined,
      containsForbiddenAllowBin,
    };
  }

  // 11. Unknown / general executable command → conservative `medium`
  risk = maxRisk(risk, 'medium');
  factors.push('执行命令');
  targets.push(...extractNonFlagArgs(args).slice(0, 2).map((t) => formatDisplayTarget(t, vars)));
  return {
    risk,
    factors,
    targets,
    highlight: truncateHighlight(rawSegment),
    isTmpOnlyMutation: false,
    isSetupOnly: false,
    headlineHint: `执行 ${bin} 命令`,
    containsForbiddenAllowBin,
  };
}

function analyzeShellCommand(command: string, initialCwd?: string): ParsedCommandResult {
  return analyzeShellCommandInternal(command, initialCwd, 0);
}

function analyzeShellCommandInternal(
  command: string,
  initialCwd: string | undefined,
  depth: number,
): ParsedCommandResult {
  const vars = new Map<string, string>();
  let currentCwd = initialCwd && initialCwd.trim().length > 0 ? initialCwd.trim() : '';

  const statements = splitStatements(command);
  let overallRisk: ApprovalRiskLevel = 'low';
  const highFactors: string[] = [];
  const mediumFactors: string[] = [];
  const lowFactors: string[] = [];
  const targets: string[] = [];
  const highHighlights: string[] = [];
  const mediumHighlights: string[] = [];
  let hasTmpOperation = false;
  let testRunnerName: string | undefined;
  let hasGitRead = false;
  let headlineHint: string | undefined;
  let mediumHeadlineHint: string | undefined;
  let outboundHeadlineHint: string | undefined;
  let forbiddenAllowSeen = false;

  const effectiveEvals: SegmentEval[] = [];
  let totalPipeChains = 0;

  const substitutions = extractCommandSubstitutions(command);
  if (substitutions.length > 0 || hasCommandSubstitution(command)) {
    forbiddenAllowSeen = true;
    const onlySafeTempSubs = hasOnlySafeTempSubstitutions(command);
    if (!onlySafeTempSubs) {
      overallRisk = maxRisk(overallRisk, 'medium');
      mediumFactors.push('命令替换');
      mediumHighlights.push(truncateHighlight(command));
      if (depth < MAX_SHELL_UNWRAP_DEPTH) {
        for (const subCmd of substitutions) {
          const subParsed = analyzeShellCommandInternal(subCmd, currentCwd, depth + 1);
          overallRisk = maxRisk(overallRisk, subParsed.risk);
          if (subParsed.risk === 'high') {
            highFactors.push(...subParsed.factors);
            highHighlights.push(...subParsed.highlights);
            if (subParsed.headlineHint && !headlineHint) {
              headlineHint = subParsed.headlineHint;
            }
            if (subParsed.outboundHeadlineHint && !outboundHeadlineHint) {
              outboundHeadlineHint = subParsed.outboundHeadlineHint;
            }
          } else if (subParsed.risk === 'medium') {
            mediumFactors.push(...subParsed.factors);
            mediumHighlights.push(...subParsed.highlights);
          }
          targets.push(...subParsed.targets);
        }
      }
    }
  }

  for (const stmt of statements) {
    const pipeSegments = splitPipeSegments(stmt);
    if (pipeSegments.length === 0) continue;

    // Check pipe-level remote script execution: curl/wget/mtcurl ... | [sudo] sh/bash/python...
    if (statementExecutesRemotePipeScript(pipeSegments, vars)) {
      overallRisk = 'high';
      highFactors.push('远程脚本执行');
      highHighlights.push(truncateHighlight(stmt));
      headlineHint = '下载并直接执行远程脚本';
      forbiddenAllowSeen = true;
      const url = extractUrlTarget(tokenizeSegment(pipeSegments[0]!));
      if (url) targets.push(url);
    }

    let nonSetupSegmentsInStmt = 0;
    for (const seg of pipeSegments) {
      const rawTokens = tokenizeSegment(seg);
      if (rawTokens.length === 0) continue;

      const { cleanTokens, writeTargets, hasNonNullWriteRedir } = extractRedirections(rawTokens);
      const { tokens, isPureAssignmentOrSet } = stripHarmlessPrefixes(cleanTokens, vars, true);

      if (isPureAssignmentOrSet || tokens.length === 0) {
        continue;
      }

      const firstBin = cmdBasename(tokens[0]!.text);
      if (firstBin === 'cd' || firstBin === 'pushd' || firstBin === 'popd') {
        const dirArg = tokens[1]?.text;
        if (dirArg) {
          const expandedDir = expandVariables(dirArg, vars);
          currentCwd = resolvePathForTmpCheck(expandedDir, currentCwd || '/');
        }
        continue;
      }

      nonSetupSegmentsInStmt++;
      const evalResult = evaluateSingleCommand(
        seg,
        tokens,
        currentCwd,
        vars,
        hasNonNullWriteRedir,
        writeTargets,
        depth,
      );
      effectiveEvals.push(evalResult);

      if (evalResult.containsForbiddenAllowBin || hasNonNullWriteRedir) {
        forbiddenAllowSeen = true;
      }
      if (evalResult.isTmpOnlyMutation) hasTmpOperation = true;
      if (evalResult.testRunnerName && !testRunnerName) testRunnerName = evalResult.testRunnerName;
      if (evalResult.isGitRead) hasGitRead = true;
      if (evalResult.risk === 'high' && evalResult.headlineHint && !headlineHint) {
        headlineHint = evalResult.headlineHint;
      } else if (
        evalResult.risk === 'medium' &&
        (evalResult.headlineHint === '清理本地构建/缓存目录' ||
          evalResult.headlineHint === '删除工作区文件' ||
          evalResult.headlineHint === '切换或创建 Git 分支') &&
        !mediumHeadlineHint
      ) {
        mediumHeadlineHint = evalResult.headlineHint;
      }
      if (
        evalResult.risk === 'high' &&
        evalResult.factors.includes('外发数据') &&
        evalResult.headlineHint?.includes('发送数据') &&
        !outboundHeadlineHint
      ) {
        outboundHeadlineHint = evalResult.headlineHint;
      }

      overallRisk = maxRisk(overallRisk, evalResult.risk);
      if (evalResult.risk === 'high') {
        highFactors.push(...evalResult.factors);
        if (evalResult.highlight) highHighlights.push(evalResult.highlight);
      } else if (evalResult.risk === 'medium') {
        mediumFactors.push(...evalResult.factors);
        if (evalResult.highlight) mediumHighlights.push(evalResult.highlight);
      } else {
        lowFactors.push(...evalResult.factors);
      }

      targets.push(...evalResult.targets);
    }
    if (nonSetupSegmentsInStmt > 0) {
      totalPipeChains++;
    }
  }

  // Merge factors prioritized by severity, deduped, capped at 3
  if (hasTmpOperation && !lowFactors.includes('仅限 /tmp')) {
    lowFactors.unshift('仅限 /tmp');
  } else if (hasTmpOperation) {
    lowFactors.sort((a, b) => (a === '仅限 /tmp' ? -1 : b === '仅限 /tmp' ? 1 : 0));
  }
  const mergedFactors: string[] = [];
  for (const f of [...highFactors, ...mediumFactors, ...lowFactors]) {
    if (!mergedFactors.includes(f)) {
      mergedFactors.push(f);
    }
    if (mergedFactors.length >= 3) break;
  }

  const dedupTargets: string[] = [];
  for (const t of targets) {
    if (t && !dedupTargets.includes(t)) {
      dedupTargets.push(t);
    }
    if (dedupTargets.length >= 3) break;
  }

  const riskHighlights: string[] = [];
  if (overallRisk !== 'low') {
    for (const h of highHighlights) {
      if (h && !riskHighlights.includes(h)) {
        riskHighlights.push(h);
      }
      if (riskHighlights.length >= 3) break;
    }
    if (riskHighlights.length < 3 && overallRisk === 'medium') {
      for (const h of mediumHighlights) {
        if (
          h &&
          !riskHighlights.includes(h) &&
          !highHighlights.some((hh) => hh.includes(h))
        ) {
          riskHighlights.push(h);
        }
        if (riskHighlights.length >= 3) break;
      }
    }
  }

  // Hard security gate for `allowPattern`
  let allowPattern: ApprovalAllowPattern | undefined;
  if (
    overallRisk === 'low' &&
    !forbiddenAllowSeen &&
    !hasTmpOperation &&
    totalPipeChains === 1 &&
    effectiveEvals.length === 1
  ) {
    allowPattern = effectiveEvals[0]!.allowCandidate;
  }

  const cleanedFactors =
    overallRisk === 'low'
      ? mergedFactors
      : mergedFactors.filter((factor) => factor !== '纯只读');

  return {
    risk: overallRisk,
    factors: cleanedFactors.length > 0 ? cleanedFactors : overallRisk === 'low' ? ['纯只读'] : [],
    targets: dedupTargets,
    highlights: riskHighlights,
    hasTmpOperation,
    testRunnerName,
    hasGitRead,
    headlineHint: overallRisk === 'high' ? headlineHint : headlineHint ?? mediumHeadlineHint,
    outboundHeadlineHint,
    allowPattern,
  };
}

function buildShellHeadline(parsed: ParsedCommandResult): string {
  if (parsed.risk === 'high') {
    const f = parsed.factors;
    if (f.includes('远程脚本执行')) return '下载并直接执行远程脚本';
    if (f.includes('系统提权') && f.includes('不可逆删除')) return '提权并递归删除目录';
    if (f.includes('系统提权')) return '以管理员权限执行命令';
    if (f.includes('不可逆删除')) return '递归删除工作区目录';
    if (f.includes('强制推送')) return '强制推送代码到远端仓库';
    if (f.includes('删除远端分支')) return '删除远端 Git 分支或标签';
    if (f.includes('镜像推送')) return '镜像推送覆盖远端仓库';
    if (f.includes('推送受保护分支')) return '直接推送到受保护主分支';
    if (f.includes('丢弃本地变更')) {
      if (parsed.headlineHint === '覆盖或还原工作区文件') return parsed.headlineHint;
      return '不可逆丢弃本地 Git 变更';
    }
    if (f.includes('外发数据')) {
      return (
        parsed.outboundHeadlineHint ??
        (parsed.headlineHint?.includes('发送数据') ? parsed.headlineHint : '向外部网络发送数据')
      );
    }
    if (f.includes('敏感路径')) return '访问或修改敏感路径文件';
    if (f.includes('危险权限')) return '修改文件高危权限';
    if (f.includes('属主变更')) return '修改文件所有者';
    if (f.includes('底层写入') || f.includes('格式化磁盘')) return '执行底层磁盘写入操作';
    if (f.includes('强制杀进程')) return '强制终止运行中进程';
    if (f.includes('破坏性SQL')) return '执行破坏性数据库操作';
    if (f.includes('发布制品') || f.includes('推送镜像') || f.includes('集群变更')) {
      return '发布制品或变更线上资源';
    }
    if (f.includes('远端变更')) {
      return '变更远端 GitHub 仓库或 PR';
    }
    return parsed.headlineHint ?? '执行高危系统命令';
  }

  if (parsed.risk === 'medium') {
    const f = parsed.factors;
    if (f.includes('依赖变更')) return '安装或更新项目依赖';
    if (f.includes('Git 变更')) {
      if (parsed.headlineHint === '切换或创建 Git 分支') return parsed.headlineHint;
      return '执行 Git 仓库变更操作';
    }
    if (
      parsed.headlineHint === '清理本地构建/缓存目录' ||
      parsed.headlineHint === '删除工作区文件'
    ) {
      return parsed.headlineHint;
    }
    if (f.includes('修改工作区')) return '修改工作区文件';
    if (f.includes('访问网络')) return '访问外部网络资源';
    if (f.includes('进程/容器')) return '控制本地进程或容器';
    return parsed.headlineHint ?? '执行工作区命令';
  }

  // LOW
  if (parsed.hasTmpOperation) {
    return '清理并操作临时目录（仅限 /tmp）';
  }
  if (parsed.testRunnerName) {
    if (parsed.testRunnerName === 'vitest' || parsed.testRunnerName === 'jest' || parsed.testRunnerName === 'pytest') {
      return `运行 ${parsed.testRunnerName} 测试套件`;
    }
    if (parsed.testRunnerName === 'tsc') return '运行 TypeScript 类型检查';
    if (parsed.testRunnerName === 'eslint') return '运行 ESLint 代码检查';
    return `运行 ${parsed.testRunnerName} 校验`;
  }
  if (parsed.hasGitRead) {
    return '查看 Git 变更与状态';
  }
  return '查看或检索项目文件';
}

// ============================================================================
// Deny Rule Suggestion Generator
// ============================================================================

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wrapWordBoundary(escapedToken: string, rawToken: string): string {
  const startsWord = /^[A-Za-z0-9_]/.test(rawToken);
  const endsWord = /[A-Za-z0-9_]$/.test(rawToken);
  return `${startsWord ? '\\b' : ''}${escapedToken}${endsWord ? '\\b' : ''}`;
}

function validateRegexMatch(pattern: string, command: string): boolean {
  try {
    const re = new RegExp(pattern);
    return re.test(command);
  } catch {
    return false;
  }
}

function buildDenyRuleSuggestion(command: string, parsed: ParsedCommandResult): ApprovalDenyRuleSuggestion | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const candidates: Array<{
    readonly condition: boolean;
    readonly regexPattern: string;
    readonly displayLabel: string;
    readonly reason: string;
  }> = [
    {
      condition: parsed.factors.includes('远程脚本执行'),
      regexPattern:
        '\\b(?:curl|wget|mtcurl)\\b.*\\|\\s*(?:(?:sudo|doas)\\s+(?:-[A-Za-z]+(?:\\s+\\S+)?\\s+)*)?(?:sh|bash|zsh|dash|ksh|python3?|node|ruby|perl)\\b',
      displayLabel: 'curl/wget | sh',
      reason: '阻止直接下载并执行未审计的远程脚本',
    },
    {
      condition: parsed.factors.includes('强制推送'),
      regexPattern: '\\bgit\\b[^;&|\\n]*\\s+push\\b.*(?:--force(?:-with-lease)?|-f\\b)',
      displayLabel: 'git push --force / -f',
      reason: '阻止强制推送覆盖远端分支历史',
    },
    {
      condition: parsed.factors.includes('删除远端分支'),
      regexPattern: '\\bgit\\b[^;&|\\n]*\\s+push\\b[^;&|\\n]*(?:--delete\\b|\\s+:\\S+)',
      displayLabel: 'git push --delete',
      reason: '阻止删除远端 Git 分支或标签',
    },
    {
      condition: parsed.factors.includes('镜像推送'),
      regexPattern: '\\bgit\\b[^;&|\\n]*\\s+push\\b[^;&|\\n]*--mirror\\b',
      displayLabel: 'git push --mirror',
      reason: '阻止镜像推送覆盖远端仓库',
    },
    {
      condition: parsed.factors.includes('推送受保护分支'),
      regexPattern:
        '\\bgit\\b[^;&|\\n]*\\s+push\\b[^;&|\\n]*(?:\\s|:)(?:refs/heads/)?(?:main|master)(?:\\s|$|;|&|\\|)',
      displayLabel: 'git push 到主干分支',
      reason: '阻止直接推送代码到受保护主分支',
    },
    {
      condition: parsed.factors.includes('不可逆删除'),
      regexPattern: '\\brm\\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\\s+-f|-f\\s+-r|-r\\b|--recursive\\b)',
      displayLabel: 'rm -rf / rm -r',
      reason: '阻止递归删除目录导致不可逆数据丢失',
    },
    {
      condition:
        parsed.factors.includes('丢弃本地变更') && /\bgit\b[^;&|\n]*\s+reset\b[^;&|\n]*--hard\b/.test(trimmed),
      regexPattern: '\\bgit\\b[^;&|\\n]*\\s+reset\\b[^;&|\\n]*--hard\\b',
      displayLabel: 'git reset --hard',
      reason: '阻止不可逆丢弃本地未提交变更',
    },
    {
      condition: parsed.factors.includes('丢弃本地变更') && /\bgit\b[^;&|\n]*\s+clean\b/.test(trimmed),
      regexPattern: '\\bgit\\b[^;&|\\n]*\\s+clean\\s+-[a-zA-Z]*f',
      displayLabel: 'git clean -f',
      reason: '阻止强制清理工作区未跟踪文件',
    },
    {
      condition: parsed.factors.includes('外发数据'),
      regexPattern: '\\b(?:curl|wget)\\b.*(?:-[XdFT]|--data|--form|--upload-file|--request)',
      displayLabel: 'curl/wget 外发数据',
      reason: '阻止向外部网络上传或发送数据',
    },
    {
      condition: parsed.factors.includes('系统提权'),
      regexPattern: '\\b(?:sudo|doas)\\s+',
      displayLabel: 'sudo 提权执行',
      reason: '阻止命令以管理员权限提权执行',
    },
    {
      condition: parsed.factors.includes('危险权限'),
      regexPattern: '\\bchmod\\b.*\\b777\\b',
      displayLabel: 'chmod 777',
      reason: '阻止将文件权限开放为全局可读写执行',
    },
    {
      condition: parsed.factors.includes('强制杀进程'),
      regexPattern:
        '\\b(?:kill|pkill|killall)\\b[^\\n]*(?:-9\\b|-s\\s*(?:9|(?:SIG)?KILL)\\b|-(?:SIG)?KILL\\b|--signal(?:=|\\s+)(?:9|(?:SIG)?KILL)\\b)',
      displayLabel: 'kill -9 / pkill -9',
      reason: '阻止使用 SIGKILL 强制终止进程',
    },
    {
      condition: parsed.factors.includes('破坏性SQL'),
      regexPattern: '\\b(?:DROP\\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\\s+TABLE|DELETE\\s+FROM)\\b',
      displayLabel: 'SQL 破坏性语句',
      reason: '阻止执行不可逆的数据库删除或清空操作',
    },
  ];

  for (const c of candidates) {
    if (c.condition && validateRegexMatch(c.regexPattern, trimmed)) {
      return {
        regexPattern: c.regexPattern,
        displayLabel: c.displayLabel,
        reason: c.reason,
      };
    }
  }

  // Fallback: extract core executable prefix (1-2 non-path tokens)
  const vars = new Map<string, string>();
  const stmts = splitStatements(trimmed);
  let coreTokens: readonly RawToken[] = [];
  for (const stmt of stmts) {
    const segs = splitPipeSegments(stmt);
    for (const seg of segs) {
      const toks = tokenizeSegment(seg);
      const { cleanTokens } = extractRedirections(toks);
      const { tokens, isPureAssignmentOrSet } = stripHarmlessPrefixes(cleanTokens, vars, true);
      if (isPureAssignmentOrSet || tokens.length === 0) continue;
      const b = cmdBasename(tokens[0]!.text);
      if (b === 'cd' || b === 'pushd' || b === 'popd') continue;
      coreTokens = tokens;
      break;
    }
    if (coreTokens.length > 0) break;
  }

  if (coreTokens.length > 0) {
    const t0 = coreTokens[0]!.text;
    const bin = cmdBasename(t0);
    const t0Boundary = wrapWordBoundary(escapeRegexLiteral(t0), t0);

    if (bin === 'git') {
      const { subcommand, subIdx } = parseGitCommandTokens(coreTokens);
      if (subcommand && /^[A-Za-z0-9:_-]{1,32}$/.test(subcommand)) {
        const subBoundary = wrapWordBoundary(escapeRegexLiteral(subcommand), subcommand);
        const sep = subIdx === 1 ? '\\s+' : '[^;&|\\n]*\\s+';
        const regexPattern = `${t0Boundary}${sep}${subBoundary}`;
        const displayLabel = `${t0} ${subcommand}`;
        if (validateRegexMatch(regexPattern, trimmed)) {
          return {
            regexPattern,
            displayLabel,
            reason: `阻止执行 ${displayLabel}`,
          };
        }
      }
    }

    if (bin === 'kubectl') {
      const { subcommand, hadFlagsBeforeSubcmd } = parseSubcommandSkippingFlags(
        coreTokens.slice(1),
        KUBECTL_VALUE_FLAGS,
        KUBECTL_SHORT_ATTACHED_PREFIXES,
      );
      if (subcommand && /^[A-Za-z0-9:_-]{1,32}$/.test(subcommand)) {
        const subBoundary = wrapWordBoundary(escapeRegexLiteral(subcommand), subcommand);
        const sep = hadFlagsBeforeSubcmd ? '[^;&|\\n]*\\s+' : '\\s+';
        const regexPattern = `${t0Boundary}${sep}${subBoundary}`;
        const displayLabel = `${t0} ${subcommand}`;
        if (validateRegexMatch(regexPattern, trimmed)) {
          return {
            regexPattern,
            displayLabel,
            reason: `阻止执行 ${displayLabel}`,
          };
        }
      }
    }

    if (bin === 'docker' || bin === 'docker-compose' || bin === 'podman') {
      const { subcommand, hadFlagsBeforeSubcmd } = parseSubcommandSkippingFlags(
        coreTokens.slice(1),
        DOCKER_GLOBAL_VALUE_FLAGS,
      );
      if (subcommand && /^[A-Za-z0-9:_-]{1,32}$/.test(subcommand)) {
        const subBoundary = wrapWordBoundary(escapeRegexLiteral(subcommand), subcommand);
        const sep = hadFlagsBeforeSubcmd ? '[^;&|\\n]*\\s+' : '\\s+';
        const regexPattern = `${t0Boundary}${sep}${subBoundary}`;
        const displayLabel = `${t0} ${subcommand}`;
        if (validateRegexMatch(regexPattern, trimmed)) {
          return {
            regexPattern,
            displayLabel,
            reason: `阻止执行 ${displayLabel}`,
          };
        }
      }
    }

    if (bin === 'gh') {
      const { positionals } = parseSubcommandSkippingFlags(
        coreTokens.slice(1),
        GH_GLOBAL_VALUE_FLAGS,
        GH_SHORT_ATTACHED_PREFIXES,
      );
      const sub1 = positionals[0];
      const sub2 = positionals[1];
      if (sub1 && /^[A-Za-z0-9:_-]{1,32}$/.test(sub1)) {
        const sub1Boundary = wrapWordBoundary(escapeRegexLiteral(sub1), sub1);
        if (sub2 && /^[A-Za-z0-9:_-]{1,32}$/.test(sub2)) {
          const sub2Boundary = wrapWordBoundary(escapeRegexLiteral(sub2), sub2);
          const contiguous =
            coreTokens[1]?.text === sub1 && coreTokens[2]?.text === sub2;
          const regexPattern = contiguous
            ? `${t0Boundary}\\s+${sub1Boundary}\\s+${sub2Boundary}`
            : `${t0Boundary}[^;&|\\n]*\\s+${sub1Boundary}[^;&|\\n]*\\s+${sub2Boundary}`;
          const displayLabel = `${t0} ${sub1} ${sub2}`;
          if (validateRegexMatch(regexPattern, trimmed)) {
            return {
              regexPattern,
              displayLabel,
              reason: `阻止执行 ${displayLabel}`,
            };
          }
        }
        const contiguous1 = coreTokens[1]?.text === sub1;
        const regexPattern = contiguous1
          ? `${t0Boundary}\\s+${sub1Boundary}`
          : `${t0Boundary}[^;&|\\n]*\\s+${sub1Boundary}`;
        const displayLabel = `${t0} ${sub1}`;
        if (validateRegexMatch(regexPattern, trimmed)) {
          return {
            regexPattern,
            displayLabel,
            reason: `阻止执行 ${displayLabel}`,
          };
        }
      }
    }

    const t1 = coreTokens[1]?.text;
    const isSubcmd =
      t1 !== undefined &&
      !t1.startsWith('-') &&
      !t1.includes('/') &&
      !t1.includes('.') &&
      /^[A-Za-z0-9:_-]{1,24}$/.test(t1);

    const prefixTokens = isSubcmd ? [t0, t1!] : [t0];
    const displayLabel = prefixTokens.join(' ');
    const regexParts = prefixTokens.map((tok) => wrapWordBoundary(escapeRegexLiteral(tok), tok));
    const regexPattern = regexParts.join('\\s+');
    if (validateRegexMatch(regexPattern, trimmed)) {
      return {
        regexPattern,
        displayLabel,
        reason: `阻止执行 ${displayLabel}`,
      };
    }
  }

  const safeLiteral = escapeRegexLiteral(trimmed.slice(0, 64));
  if (validateRegexMatch(safeLiteral, trimmed)) {
    return {
      regexPattern: safeLiteral,
      displayLabel: trimmed.slice(0, 28),
      reason: `阻止执行 ${trimmed.slice(0, 28)}`,
    };
  }

  return undefined;
}

// ============================================================================
// Non-Shell Helper & Cross-Agent File Conflict Detection (0-Token)
// ============================================================================

const MAX_ACTIVE_CONFLICTS = 5;

const GENERIC_BASENAME_FILES = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'index.mjs',
  'index.cjs',
  'main.ts',
  'main.js',
  'main.py',
  'main.go',
  'main.rs',
  'main.swift',
  'mod.rs',
  'lib.rs',
  '__init__.py',
  'types.ts',
  'utils.ts',
  'helpers.ts',
  'constants.ts',
  'config.ts',
  'package.json',
  'tsconfig.json',
  'readme.md',
  'makefile',
  'dockerfile',
]);

const WRITE_TOOL_PATH_KEYS = new Set([
  'file_path',
  'filepath',
  'path',
  'target_file',
  'targetfile',
  'notebook_path',
  'file',
  'files',
]);

function normalizeConflictPath(rawPath: string, cwd?: string): string | undefined {
  let cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '').trim();
  if (
    cleaned.length === 0 ||
    cleaned === '.' ||
    cleaned === '/dev/null' ||
    /^https?:\/\//i.test(cleaned) ||
    cleaned.startsWith('&')
  ) {
    return undefined;
  }

  cleaned = cleaned.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/g, '');
  if (cleaned.length === 0) return undefined;

  let norm = normalizePosixPath(cleaned).replace(/^(?:\.\/)+/, '');
  if (norm.length === 0 || norm === '.') return undefined;

  if (cwd !== undefined && cwd.trim().length > 0) {
    const rawCwd = cwd.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/g, '');
    const normCwd = normalizePosixPath(rawCwd);
    if (normCwd.length > 0 && normCwd !== '.') {
      if (norm === normCwd) return undefined;
      const prefix = normCwd === '/' ? '/' : `${normCwd}/`;
      if (norm.startsWith(prefix)) {
        norm = norm.slice(prefix.length).replace(/^(?:\.\/)+/, '');
      }
    }
  }

  if (norm.length === 0 || norm === '.') return undefined;
  return norm;
}

function basenameOfConflictPath(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function extractPathLikeTokensFromText(text: string): string[] {
  const out: string[] = [];
  const tokenRe = /(?:~\/|\/|\.\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_@.-]+)+|(?:^|[\s'"`(])([A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10})(?=$|[\s'"`),;:!?\]])/gm;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    const raw = (match[1] ?? match[0]).trim().replace(/^['"`(]+|['"`),;:!?\]]+$/g, '');
    if (raw.length > 0 && !/^https?:/i.test(raw) && !raw.startsWith('...')) {
      out.push(raw);
    }
  }
  return out;
}

function collectJsonPathValues(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonPathValues(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (WRITE_TOOL_PATH_KEYS.has(k.toLowerCase())) {
        collectJsonPathValues(v, out);
      } else if (k.toLowerCase() === 'edits' && Array.isArray(v)) {
        collectJsonPathValues(v, out);
      }
    }
  }
}

function extractPatchTargetPaths(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const applyMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(line.trim());
    if (applyMatch?.[1]) {
      out.push(applyMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/.exec(line.trim());
    if (moveMatch?.[1]) {
      out.push(moveMatch[1].trim());
      continue;
    }
    const diffMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)$/.exec(line.trim());
    if (diffMatch?.[1] && diffMatch[1].trim() !== '/dev/null') {
      out.push(diffMatch[1].trim());
    }
  }
  return out;
}

function extractWriteToolTargetCandidates(
  command: string | undefined,
  reason: string | undefined,
  briefTargets: readonly string[] | undefined,
): string[] {
  const candidates: string[] = [];
  const addCandidate = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  if (command && command.trim().length > 0) {
    const trimmed = command.trim();
    const patchPaths = extractPatchTargetPaths(trimmed);
    if (patchPaths.length > 0) {
      for (const p of patchPaths) addCandidate(p);
    } else if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const jsonPaths: string[] = [];
        collectJsonPathValues(parsed, jsonPaths);
        for (const p of jsonPaths) addCandidate(p);
      } catch {
        for (const tok of extractPathLikeTokensFromText(trimmed)) addCandidate(tok);
      }
    } else if (!trimmed.includes('\n')) {
      if (trimmed.includes(',') && !trimmed.includes(' ')) {
        for (const part of trimmed.split(',')) addCandidate(part);
      } else {
        addCandidate(trimmed);
        for (const tok of extractPathLikeTokensFromText(trimmed)) addCandidate(tok);
      }
    } else {
      for (const tok of extractPathLikeTokensFromText(trimmed)) addCandidate(tok);
    }
  }

  if (reason && reason.trim().length > 0) {
    for (const tok of extractPathLikeTokensFromText(reason)) {
      addCandidate(tok);
    }
  }

  if (briefTargets) {
    for (const t of briefTargets) {
      if (!t.startsWith('...')) {
        addCandidate(t);
      }
    }
  }

  return candidates;
}

function extractNonFlagArgsSkippingValues(
  args: readonly RawToken[],
  valueFlags: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (valueFlags.has(t) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    out.push(t);
  }
  return out;
}

function extractSedInPlaceTargets(args: readonly RawToken[]): string[] {
  const positionals: string[] = [];
  let sawScriptFlag = false;
  let endOfFlags = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    const t = tok.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (t === '-e' || t === '-f' || t === '--expression' || t === '--file') {
        sawScriptFlag = true;
        if (i + 1 < args.length) i++;
        continue;
      }
      if (t.startsWith('--expression=') || t.startsWith('--file=')) {
        sawScriptFlag = true;
        continue;
      }
      if (t === '-i' && i + 1 < args.length && args[i + 1]!.text === '') {
        // macOS `sed -i '' 's/.../' file`
        i++;
      }
      continue;
    }
    positionals.push(t);
  }

  if (sawScriptFlag) {
    return positionals;
  }
  return positionals.length >= 2 ? positionals.slice(1) : [];
}

function extractPerlOrRubyInPlaceTargets(args: readonly RawToken[]): string[] {
  const positionals: string[] = [];
  let sawExprFlag = false;
  let endOfFlags = false;
  const valueFlags = new Set(['-e', '-E', '-I', '-M', '-m', '-x', '-C']);

  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (t === '-e' || t === '-E') {
        sawExprFlag = true;
        if (i + 1 < args.length) i++;
        continue;
      }
      if (valueFlags.has(t) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    positionals.push(t);
  }

  if (sawExprFlag) {
    return positionals;
  }
  return positionals.length >= 2 ? positionals.slice(1) : [];
}

function extractSegmentWriteCandidates(
  tokens: readonly RawToken[],
  currentCwd: string,
  vars: Map<string, string>,
  writeTargets: readonly string[],
  depth: number,
): string[] {
  const candidates: string[] = [];
  const pushResolved = (raw: string, baseCwd = currentCwd): void => {
    const expanded = expandVariables(raw, vars).trim();
    if (!expanded || /\$[A-Za-z_{]/.test(expanded)) return;
    if (
      baseCwd &&
      !expanded.startsWith('/') &&
      !expanded.startsWith('~') &&
      !/^[A-Za-z]:\//.test(expanded)
    ) {
      candidates.push(normalizePosixPath(`${baseCwd}/${expanded}`));
    } else {
      candidates.push(expanded);
    }
  };

  for (const wt of writeTargets) {
    pushResolved(wt);
  }

  if (tokens.length === 0) {
    return candidates;
  }

  const rawCmd = tokens[0]!.text;
  const bin = cmdBasename(rawCmd);
  const args = tokens.slice(1);
  const argTexts = args.map((a) => a.text);

  if (bin === 'sudo' || bin === 'doas' || bin === 'su') {
    const { innerTokens } = unwrapPrivilegeTokens(tokens);
    if (innerTokens.length > 0) {
      candidates.push(
        ...extractSegmentWriteCandidates(innerTokens, currentCwd, vars, [], depth),
      );
    }
    return candidates;
  }

  if (SHELL_WRAPPER_BINS.has(bin) && depth < MAX_SHELL_UNWRAP_DEPTH) {
    const innerScript = extractShellWrapperCommand(tokens);
    if (innerScript !== undefined) {
      candidates.push(...extractShellWriteCandidates(innerScript, currentCwd, depth + 1));
    }
    return candidates;
  }

  if (bin === 'rm') {
    for (const target of extractRmFlagsAndTargets(args).targets) {
      pushResolved(target);
    }
    return candidates;
  }

  if (bin === 'mv') {
    for (const target of extractNonFlagArgsSkippingValues(args, new Set(['-t', '--target-directory']))) {
      pushResolved(target);
    }
    return candidates;
  }

  if (bin === 'cp' || bin === 'install' || bin === 'ln') {
    let explicitDir: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!.text;
      if ((t === '-t' || t === '--target-directory') && i + 1 < args.length) {
        explicitDir = args[i + 1]!.text;
      } else if (t.startsWith('--target-directory=')) {
        explicitDir = t.slice('--target-directory='.length);
      }
    }
    if (explicitDir) {
      pushResolved(explicitDir);
    } else {
      const valueFlags =
        bin === 'install' ? new Set(['-m', '--mode', '-o', '--owner', '-g', '--group', '-t']) : new Set<string>();
      const positionals = extractNonFlagArgsSkippingValues(args, valueFlags);
      if (positionals.length > 0) {
        pushResolved(positionals[positionals.length - 1]!);
      }
    }
    return candidates;
  }

  if (bin === 'touch' || bin === 'mkdir' || bin === 'rmdir' || bin === 'tee' || bin === 'shred') {
    for (const target of extractNonFlagArgsSkippingValues(args, new Set(['-m', '--mode']))) {
      pushResolved(target);
    }
    return candidates;
  }

  if (bin === 'truncate') {
    for (const target of extractNonFlagArgsSkippingValues(
      args,
      new Set(['-s', '--size', '-r', '--reference']),
    )) {
      pushResolved(target);
    }
    return candidates;
  }

  if (bin === 'chmod' || bin === 'chown' || bin === 'chgrp') {
    const positionals = extractNonFlagArgsSkippingValues(args, new Set(['--reference']));
    for (const target of positionals.slice(1)) {
      pushResolved(target);
    }
    return candidates;
  }

  if (bin === 'sed' || bin === 'gsed') {
    const isInPlace = argTexts.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place');
    if (isInPlace) {
      for (const target of extractSedInPlaceTargets(args)) {
        pushResolved(target);
      }
    }
    return candidates;
  }

  if (bin === 'perl' || bin === 'ruby') {
    const isInPlace = argTexts.some(
      (a) => a === '-i' || /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'),
    );
    if (isInPlace) {
      for (const target of extractPerlOrRubyInPlaceTargets(args)) {
        pushResolved(target);
      }
    }
    return candidates;
  }

  if (AWK_BINS.has(bin)) {
    const awkInfo = analyzeAwkCommand(args);
    for (const target of awkInfo.writeTargets) {
      pushResolved(target);
    }
    return candidates;
  }

  if (bin === 'sort') {
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!.text;
      if ((t === '-o' || t === '--output') && i + 1 < args.length) {
        pushResolved(args[i + 1]!.text);
      } else if (t.startsWith('--output=')) {
        pushResolved(t.slice('--output='.length));
      }
    }
    return candidates;
  }

  if (bin === 'dd') {
    for (const a of argTexts) {
      if (a.startsWith('of=') && a.length > 3) {
        pushResolved(a.slice(3));
      }
    }
    return candidates;
  }

  if (bin === 'patch') {
    let patchDir = currentCwd;
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!.text;
      if ((t === '-d' || t === '--directory') && i + 1 < args.length) {
        const dirVal = expandVariables(args[i + 1]!.text, vars);
        patchDir = resolvePathForTmpCheck(dirVal, currentCwd || '/');
      } else if ((t === '-o' || t === '--output') && i + 1 < args.length) {
        pushResolved(args[i + 1]!.text, patchDir);
      }
    }
    for (const target of extractNonFlagArgsSkippingValues(
      args,
      new Set(['-d', '--directory', '-p', '--strip', '-i', '--input', '-o', '--output', '-r', '--reject-file', '-F', '--fuzz', '-B', '--prefix']),
    )) {
      pushResolved(target, patchDir);
    }
    return candidates;
  }

  if (bin === 'curl' || bin === 'wget') {
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!.text;
      if (
        ((bin === 'curl' && (t === '-o' || t === '--output')) ||
          (bin === 'wget' && (t === '-O' || t === '--output-document'))) &&
        i + 1 < args.length
      ) {
        pushResolved(args[i + 1]!.text);
      } else if (t.startsWith('--output=') || t.startsWith('--output-document=')) {
        pushResolved(t.slice(t.indexOf('=') + 1));
      }
    }
    return candidates;
  }

  if (bin === 'git') {
    let gitCwd = currentCwd;
    const { subcommand: subcmd, subIdx, subArgs } = parseGitCommandTokens(tokens);
    for (let i = 1; i < subIdx; i++) {
      const flag = tokens[i]!.text;
      if ((flag === '-C' || flag === '--work-tree') && i + 1 < subIdx) {
        const dirVal = expandVariables(tokens[i + 1]!.text, vars);
        gitCwd = resolvePathForTmpCheck(dirVal, gitCwd || '/');
        i++;
      } else if (flag.startsWith('-C') && flag.length > 2) {
        const dirVal = expandVariables(flag.slice(2), vars);
        gitCwd = resolvePathForTmpCheck(dirVal, gitCwd || '/');
      } else if (flag.startsWith('--work-tree=') && flag.length > '--work-tree='.length) {
        const dirVal = expandVariables(flag.slice('--work-tree='.length), vars);
        gitCwd = resolvePathForTmpCheck(dirVal, gitCwd || '/');
      }
    }
    if (
      subcmd === 'checkout' ||
      subcmd === 'restore' ||
      subcmd === 'reset' ||
      subcmd === 'rm' ||
      subcmd === 'mv' ||
      subcmd === 'apply' ||
      subcmd === 'clean'
    ) {
      const gitValueFlags = new Set([
        '-b',
        '-B',
        '-s',
        '--source',
        '-p',
        '-m',
        '-F',
        '--orphan',
        '--work-tree',
        '--git-dir',
      ]);
      for (const target of extractNonFlagArgsSkippingValues(subArgs, gitValueFlags)) {
        pushResolved(target, gitCwd);
      }
    }
    return candidates;
  }

  if (bin === 'find') {
    const hasDelete = argTexts.includes('-delete');
    const execIdx = argTexts.findIndex((a) => a === '-exec' || a === '-execdir');
    if (hasDelete) {
      const searchPaths = extractNonFlagArgs(args).filter((a) => !a.startsWith('(') && a !== '!');
      for (const p of searchPaths) pushResolved(p);
    } else if (execIdx >= 0) {
      const endIdx = argTexts.findIndex((a, i) => i > execIdx && (a === ';' || a === '+'));
      const execTokens = args.slice(execIdx + 1, endIdx >= 0 ? endIdx : undefined);
      if (execTokens.length > 0) {
        const execBin = cmdBasename(execTokens[0]!.text);
        if (
          execBin === 'rm' ||
          execBin === 'mv' ||
          execBin === 'cp' ||
          execBin === 'chmod' ||
          execBin === 'chown' ||
          execBin === 'sed' ||
          execBin === 'perl' ||
          execBin === 'truncate'
        ) {
          const searchPaths = extractNonFlagArgs(args.slice(0, execIdx)).filter(
            (a) => !a.startsWith('(') && a !== '!',
          );
          for (const p of searchPaths) pushResolved(p);
          candidates.push(...extractSegmentWriteCandidates(execTokens, currentCwd, vars, [], depth));
        }
      }
    }
    return candidates;
  }

  if (bin === 'prettier' || bin === 'eslint') {
    const isMutating =
      (bin === 'prettier' && (argTexts.includes('--write') || argTexts.includes('-w'))) ||
      (bin === 'eslint' && argTexts.includes('--fix'));
    if (isMutating) {
      for (const target of extractNonFlagArgs(args)) {
        pushResolved(target);
      }
    }
    return candidates;
  }

  if (bin === 'npx' || bin === 'bunx') {
    const unwrapped = unwrapRunnerPackageTool(bin, args);
    if (unwrapped && (unwrapped.toolBase === 'prettier' || unwrapped.toolBase === 'eslint')) {
      return extractSegmentWriteCandidates(
        [{ text: unwrapped.toolBase, raw: unwrapped.toolBase, wasQuoted: false }, ...unwrapped.toolArgs],
        currentCwd,
        vars,
        [],
        depth,
      );
    }
    if (unwrapped && ALLOWABLE_NPX_TOOLS.has(unwrapped.toolBase)) {
      return candidates;
    }
  }

  if ((bin === 'pnpm' || bin === 'yarn' || bin === 'npm' || bin === 'bun') && (argTexts[0] === 'dlx' || argTexts[0] === 'exec')) {
    const unwrapped = unwrapRunnerPackageTool(bin, args.slice(1));
    if (unwrapped && (unwrapped.toolBase === 'prettier' || unwrapped.toolBase === 'eslint')) {
      return extractSegmentWriteCandidates(
        [{ text: unwrapped.toolBase, raw: unwrapped.toolBase, wasQuoted: false }, ...unwrapped.toolArgs],
        currentCwd,
        vars,
        [],
        depth,
      );
    }
  }

  if ((bin === 'yarn' || bin === 'pnpm' || bin === 'bun') && (cmdBasename(argTexts[0] ?? '') === 'prettier' || cmdBasename(argTexts[0] ?? '') === 'eslint')) {
    return extractSegmentWriteCandidates(args, currentCwd, vars, [], depth);
  }

  if (
    PURE_READ_ONLY_CMDS.has(bin) ||
    bin === 'vitest' ||
    bin === 'jest' ||
    bin === 'pytest' ||
    bin === 'tsc' ||
    bin === 'npm' ||
    bin === 'pnpm' ||
    bin === 'yarn' ||
    bin === 'swift' ||
    bin === 'cargo' ||
    bin === 'go' ||
    bin === 'pip' ||
    bin === 'pip3' ||
    bin === 'brew' ||
    bin === 'kill' ||
    bin === 'pkill' ||
    bin === 'killall' ||
    bin === 'docker' ||
    bin === 'docker-compose' ||
    bin === 'kubectl' ||
    bin === 'ssh' ||
    bin === 'scp' ||
    bin === 'sftp' ||
    bin === 'gh'
  ) {
    return candidates;
  }

  // Known read-only python/node test invocations
  if (
    (bin === 'python' || bin === 'python3') &&
    argTexts[0] === '-m' &&
    (argTexts[1] === 'pytest' || argTexts[1] === 'unittest')
  ) {
    return candidates;
  }
  if (bin === 'node' && (argTexts.includes('--test') || argTexts.includes('--check') || argTexts.includes('-c'))) {
    return candidates;
  }

  // General non-readonly command: extract non-flag arguments and any path-like tokens in inline scripts
  for (const target of extractNonFlagArgs(args)) {
    pushResolved(target);
  }
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if ((t === '-c' || t === '-e') && i + 1 < args.length) {
      for (const tok of extractPathLikeTokensFromText(args[i + 1]!.text)) {
        pushResolved(tok);
      }
    }
  }

  return candidates;
}

function extractShellWriteCandidates(
  command: string,
  initialCwd?: string,
  depth = 0,
): string[] {
  const vars = new Map<string, string>();
  let currentCwd = initialCwd && initialCwd.trim().length > 0 ? initialCwd.trim() : '';
  const candidates: string[] = [];

  if (depth < MAX_SHELL_UNWRAP_DEPTH) {
    for (const subCmd of extractCommandSubstitutions(command)) {
      candidates.push(...extractShellWriteCandidates(subCmd, currentCwd, depth + 1));
    }
  }

  const statements = splitStatements(command);
  for (const stmt of statements) {
    const pipeSegments = splitPipeSegments(stmt);
    for (const seg of pipeSegments) {
      const rawTokens = tokenizeSegment(seg);
      if (rawTokens.length === 0) continue;

      const { cleanTokens, writeTargets } = extractRedirections(rawTokens);
      const { tokens, isPureAssignmentOrSet } = stripHarmlessPrefixes(cleanTokens, vars, true);

      if (!isPureAssignmentOrSet && tokens.length > 0) {
        const firstBin = cmdBasename(tokens[0]!.text);
        if (firstBin === 'cd' || firstBin === 'pushd' || firstBin === 'popd') {
          const dirArg = tokens[1]?.text;
          if (dirArg) {
            const expandedDir = expandVariables(dirArg, vars);
            currentCwd = resolvePathForTmpCheck(expandedDir, currentCwd || '/');
          }
          continue;
        }
      }

      const effectiveTokens = isPureAssignmentOrSet ? [] : tokens;
      candidates.push(
        ...extractSegmentWriteCandidates(effectiveTokens, currentCwd, vars, writeTargets, depth),
      );
    }
  }

  return candidates;
}

interface ActivePeerFileEntry {
  readonly filePath: string;
  readonly fileName: string;
  readonly agents: string[];
}

function matchCandidateToPeerFiles(
  candidate: string,
  peerFileMap: ReadonlyMap<string, ActivePeerFileEntry>,
): ActivePeerFileEntry[] {
  // 1. Exact normalized path match
  const exact = peerFileMap.get(candidate);
  if (exact) {
    return [exact];
  }

  // 2. Suffix path match (requires at least one '/' to avoid ambiguous short-word false positives)
  const suffixMatches: ActivePeerFileEntry[] = [];
  const candidateHasSlash = candidate.includes('/');
  for (const entry of peerFileMap.values()) {
    if (candidateHasSlash && entry.filePath.endsWith(`/${candidate}`)) {
      suffixMatches.push(entry);
    } else if (entry.filePath.includes('/') && candidate.endsWith(`/${entry.filePath}`)) {
      suffixMatches.push(entry);
    }
  }
  if (suffixMatches.length > 0) {
    return suffixMatches;
  }

  // 3. Conservative unique basename match (only for non-generic filenames with extension)
  if (
    !candidateHasSlash &&
    !GENERIC_BASENAME_FILES.has(candidate.toLowerCase()) &&
    /\.[A-Za-z0-9]{1,10}$/.test(candidate)
  ) {
    const basenameMatches: ActivePeerFileEntry[] = [];
    for (const entry of peerFileMap.values()) {
      if (entry.fileName === candidate) {
        basenameMatches.push(entry);
      }
    }
    if (basenameMatches.length === 1) {
      return basenameMatches;
    }
  }

  return [];
}

function detectApprovalFileConflicts(
  input: AnalyzeApprovalInput,
  briefTargets?: readonly string[],
): readonly ApprovalFileConflictHint[] {
  const peers = input.activePeerMutations;
  if (!peers || peers.length === 0) {
    return [];
  }

  const requestSessionId = input.requestSessionId?.trim();
  const peerFileMap = new Map<string, ActivePeerFileEntry>();

  for (const peer of peers) {
    if (peer.isRunning !== true) continue;
    const peerSessionId = peer.sessionId.trim();
    if (requestSessionId && peerSessionId === requestSessionId) continue;

    const agentLabel = peer.agentLabel.trim() || peerSessionId;
    if (!agentLabel) continue;

    for (const rawFile of peer.mutatedFiles) {
      const norm = normalizeConflictPath(rawFile, input.cwd);
      if (!norm) continue;

      let entry = peerFileMap.get(norm);
      if (!entry) {
        entry = {
          filePath: norm,
          fileName: basenameOfConflictPath(norm),
          agents: [],
        };
        peerFileMap.set(norm, entry);
      }
      if (!entry.agents.includes(agentLabel)) {
        entry.agents.push(agentLabel);
      }
    }
  }

  if (peerFileMap.size === 0) {
    return [];
  }

  const normalizedTool = input.toolName.trim().toLowerCase();
  if (
    READ_TOOL_NAMES.has(normalizedTool) ||
    WEB_READ_TOOL_NAMES.has(normalizedTool) ||
    EXIT_PLAN_TOOL_NAMES.has(normalizedTool)
  ) {
    return [];
  }

  let rawCandidates: string[];
  if (isWriteToolName(normalizedTool)) {
    rawCandidates = extractWriteToolTargetCandidates(input.command, input.reason, briefTargets);
  } else if (SHELL_TOOL_NAMES.has(normalizedTool) || (input.command && input.command.trim().length > 0)) {
    rawCandidates = input.command ? extractShellWriteCandidates(input.command, input.cwd) : [];
  } else if (
    input.reason &&
    /(?:write|edit|patch|create|delete|modify|update|save|replace)/i.test(normalizedTool)
  ) {
    rawCandidates = extractPathLikeTokensFromText(input.reason);
  } else {
    rawCandidates = [];
  }

  if (rawCandidates.length === 0) {
    return [];
  }

  const conflictsByPath = new Map<
    string,
    { readonly filePath: string; readonly fileName: string; readonly conflictingAgents: string[] }
  >();

  for (const rawCandidate of rawCandidates) {
    const normCandidate = normalizeConflictPath(rawCandidate, input.cwd);
    if (!normCandidate) continue;

    const matches = matchCandidateToPeerFiles(normCandidate, peerFileMap);
    for (const matched of matches) {
      let conflict = conflictsByPath.get(matched.filePath);
      if (!conflict) {
        conflict = {
          filePath: matched.filePath,
          fileName: matched.fileName,
          conflictingAgents: [],
        };
        conflictsByPath.set(matched.filePath, conflict);
      }
      for (const agent of matched.agents) {
        if (!conflict.conflictingAgents.includes(agent)) {
          conflict.conflictingAgents.push(agent);
        }
      }
    }
  }

  return [...conflictsByPath.values()].slice(0, MAX_ACTIVE_CONFLICTS);
}

/**
 * Enriches an existing `ApprovalDecisionBrief` with active cross-agent file conflict hints
 * without altering unrelated fields when no conflicts exist.
 */
export function applyApprovalPeerConflicts(
  brief: ApprovalDecisionBrief,
  input: AnalyzeApprovalInput,
): ApprovalDecisionBrief {
  const conflicts = detectApprovalFileConflicts(input, brief.targets);
  if (conflicts.length === 0) {
    return brief;
  }

  const nextRisk: ApprovalRiskLevel = brief.riskLevel === 'low' ? 'medium' : brief.riskLevel;
  const filteredFactors = brief.factors.filter(
    (factor) => factor !== '纯只读' && factor !== '跨 Agent 写冲突',
  );
  const nextFactors = ['跨 Agent 写冲突', ...filteredFactors];
  const { allowPattern: _suppressedAllowPattern, ...rest } = brief;

  return {
    ...rest,
    riskLevel: nextRisk,
    factors: nextFactors,
    activeConflicts: conflicts,
  };
}

function extractNonShellTargets(command?: string): string[] {
  if (!command) return [];
  const trimmed = command.trim();
  if (!trimmed) return [];
  const patchPaths = extractPatchTargetPaths(trimmed);
  const vars = new Map<string, string>();
  if (patchPaths.length > 0) {
    return patchPaths.slice(0, 3).map((p) => formatDisplayTarget(p, vars));
  }
  return [formatDisplayTarget(trimmed, vars)];
}

// ============================================================================
// Reversibility Classification (P6, 0-Token)
// ============================================================================

const REVERSIBILITY_SEVERITY: Readonly<Record<ApprovalReversibility, number>> = {
  read_only: 0,
  reversible_snapshot: 1,
  reversible_local: 2,
  local_state_change: 3,
  irreversible_external: 4,
};

const LOCAL_BUILD_CACHE_DIRS = new Set([
  'dist',
  'build',
  '.build',
  '.next',
  'node_modules',
  'coverage',
  '.cache',
  'tmp',
]);

const DB_CLI_BINS = new Set(['psql', 'mysql', 'sqlite3', 'mongosh', 'redis-cli']);

const DB_MUTATION_RE =
  /\b(?:DROP|DELETE|TRUNCATE|UPDATE|INSERT|ALTER|FLUSHALL|FLUSHDB)\b|\bDEL\s+|\.(?:drop|deleteOne|deleteMany|insertOne|insertMany|updateOne|updateMany)\s*\(/i;

const KUBECTL_VALUE_FLAGS = new Set([
  '-n',
  '--namespace',
  '--context',
  '--kubeconfig',
  '--cluster',
  '--user',
  '--as',
  '--as-group',
  '--token',
  '--server',
  '-s',
  '--certificate-authority',
  '--client-certificate',
  '--client-key',
  '-l',
  '--selector',
  '-o',
  '--output',
  '-f',
  '--filename',
  '--request-timeout',
]);

const KUBECTL_SHORT_ATTACHED_PREFIXES = ['-n', '-f', '-l', '-o', '-s'];

const KUBECTL_MUTATING_SUBCMDS = new Set([
  'apply',
  'delete',
  'patch',
  'scale',
  'rollout',
  'replace',
  'exec',
  'create',
  'edit',
  'drain',
  'cordon',
  'uncordon',
  'taint',
  'expose',
  'autoscale',
  'set',
]);

const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
  '-H',
  '--host',
  '-c',
  '--context',
  '--config',
  '-l',
  '--log-level',
  '--tlscacert',
  '--tlscert',
  '--tlskey',
  '-f',
  '--file',
  '-p',
  '--project-name',
  '--project-directory',
  '--env-file',
  '--profile',
]);

const GH_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '-H', '--hostname']);
const GH_SHORT_ATTACHED_PREFIXES = ['-R', '-H'];

const KUBECTL_READ_SUBCMDS = new Set([
  'get',
  'describe',
  'logs',
  'top',
  'explain',
  'version',
  'api-resources',
  'api-versions',
]);

const GIT_LOCAL_MUTATION_SUBCMDS = new Set([
  'commit',
  'reset',
  'rebase',
  'merge',
  'checkout',
  'switch',
  'stash',
  'clean',
  'cherry-pick',
  'revert',
  'pull',
  'fetch',
  'add',
  'restore',
  'am',
  'apply',
  'rm',
  'mv',
]);

const OS_LOCAL_STATE_BINS = new Set([
  'launchctl',
  'systemctl',
  'service',
  'kill',
  'pkill',
  'killall',
  'chmod',
  'chown',
  'chgrp',
  'sudo',
  'doas',
  'su',
  'codesign',
  'security',
  'tccutil',
  'open',
  'osascript',
]);

interface ReversibilityVerdict {
  readonly level: ApprovalReversibility;
  readonly reason: string;
  readonly explicit: boolean;
}

function worseVerdict(
  a: ReversibilityVerdict | undefined,
  b: ReversibilityVerdict,
): ReversibilityVerdict {
  if (!a) return b;
  return REVERSIBILITY_SEVERITY[b.level] > REVERSIBILITY_SEVERITY[a.level] ? b : a;
}

function isPathOutsideCwd(rawTarget: string, cwd?: string): boolean {
  if (!cwd || cwd.trim().length === 0) return false;
  const cleaned = rawTarget
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
  if (!cleaned) return false;
  if (cleaned.startsWith('~/') || cleaned === '~') return true;

  const cleanCwd = cwd.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/g, '');
  const normCwd = normalizePosixPath(cleanCwd);
  if (!normCwd || normCwd === '.') return false;

  if (cleaned.startsWith('/')) {
    const normTarget = normalizePosixPath(cleaned);
    if (normCwd === '/') return false;
    return normTarget !== normCwd && !normTarget.startsWith(`${normCwd}/`);
  }

  const normRel = normalizePosixPath(cleaned);
  return normRel === '..' || normRel.startsWith('../');
}

const DIRECTORY_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'app',
  'xcodeproj',
  'xcworkspace',
  'bundle',
  'framework',
  'kext',
  'plugin',
  'pkg',
  'dmg',
  'd',
  'git',
  'appex',
  'xcarchive',
  'xctemplate',
]);

const SENSITIVE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'pem',
  'key',
  'p12',
  'pfx',
  'jks',
  'keystore',
  'cer',
  'crt',
  'der',
  'db',
  'sqlite',
  'sqlite3',
  'sql',
  'kdbx',
]);

const SENSITIVE_FILE_NAME_RE =
  /(?:^|[._-])(?:secret|credential|password|passwd|private|id_rsa|id_ed25519|id_ecdsa|kubeconfig)(?:$|[._-])/iu;

function isLocalBuildOrCacheDir(
  rawTarget: string,
  currentCwd: string,
  initialCwd: string | undefined,
  vars: ReadonlyMap<string, string>,
): boolean {
  const expanded = expandVariables(rawTarget, vars)
    .trim()
    .replace(/^['"]|['"]$/g, '');
  if (!expanded || /\$[A-Za-z_{]|\$\(|`/.test(expanded) || /[*?\[]/.test(expanded)) {
    return false;
  }
  if (isStrictlyInsideTmp(rawTarget, currentCwd, vars)) {
    return true;
  }
  if (isSensitivePathText(expanded)) {
    return false;
  }
  if (expanded.split('/').some((s) => s === '..')) {
    return false;
  }
  const effectiveCwd = initialCwd && initialCwd.trim().length > 0 ? initialCwd : currentCwd || undefined;
  if (isPathOutsideCwd(expanded, effectiveCwd)) {
    return false;
  }
  const norm = normalizePosixPath(expanded.replace(/\\/g, '/').replace(/\/+$/g, ''));
  if (!norm || norm === '.' || norm === '/' || norm === '..' || norm.startsWith('../')) {
    return false;
  }
  if (norm.startsWith('/') && !effectiveCwd) {
    return false;
  }
  let checkPath = norm;
  if (norm.startsWith('/') && effectiveCwd) {
    const normCwd = normalizePosixPath(effectiveCwd.replace(/\\/g, '/').replace(/\/+$/g, ''));
    if (!normCwd || normCwd === '/' || norm === normCwd || !norm.startsWith(`${normCwd}/`)) {
      return false;
    }
    checkPath = norm.slice(normCwd.length + 1);
  }
  const segs = checkPath.split('/').filter((s) => s.length > 0);
  if (segs.length === 0 || segs.some((s) => s === '.git' || s === '.' || s === '..')) {
    return false;
  }
  return segs.some((seg) => SAFE_BUILD_CACHE_DIRS.has(seg));
}

function isSingleRegularWorkspaceFile(
  rawTarget: string,
  currentCwd: string,
  initialCwd: string | undefined,
  vars: ReadonlyMap<string, string>,
): boolean {
  const expanded = expandVariables(rawTarget, vars)
    .trim()
    .replace(/^['"]|['"]$/g, '');
  if (
    !expanded ||
    expanded.includes('\0') ||
    expanded.includes('\n') ||
    expanded.startsWith('~') ||
    /\$[A-Za-z_{]|\$\(|`/.test(expanded) ||
    /[*?\[]/.test(expanded)
  ) {
    return false;
  }
  if (expanded.split('/').some((s) => s === '..')) {
    return false;
  }
  if (isSensitivePathText(expanded)) {
    return false;
  }
  const effectiveCwd =
    initialCwd && initialCwd.trim().length > 0 ? initialCwd : currentCwd || undefined;
  if (isPathOutsideCwd(expanded, effectiveCwd)) {
    return false;
  }
  const norm = normalizePosixPath(expanded.replace(/\\/g, '/').replace(/\/+$/g, ''));
  if (!norm || norm === '.' || norm === '/' || norm === '..' || norm.startsWith('../')) {
    return false;
  }
  let relPath = norm;
  if (norm.startsWith('/')) {
    if (!effectiveCwd) return false;
    const normCwd = normalizePosixPath(effectiveCwd.replace(/\\/g, '/').replace(/\/+$/g, ''));
    if (!normCwd || normCwd === '/' || norm === normCwd || !norm.startsWith(`${normCwd}/`)) {
      return false;
    }
    relPath = norm.slice(normCwd.length + 1);
  }
  const segs = relPath.split('/').filter((s) => s.length > 0);
  if (segs.length === 0 || segs.some((s) => s === '.git' || s === '.' || s === '..')) {
    return false;
  }
  const base = segs[segs.length - 1]!;
  if (base.startsWith('.')) return false;
  if (SENSITIVE_FILE_NAME_RE.test(base)) return false;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1);
  if (!/^[a-zA-Z][a-zA-Z0-9]{0,7}$/u.test(ext)) return false;
  const extLower = ext.toLowerCase();
  if (DIRECTORY_BUNDLE_EXTENSIONS.has(extLower) || SENSITIVE_FILE_EXTENSIONS.has(extLower)) {
    return false;
  }
  return true;
}

function hasRemoteHostTarget(args: readonly RawToken[], vars: ReadonlyMap<string, string>): boolean {
  for (const tok of extractNonFlagArgs(args)) {
    const expanded = expandVariables(tok, vars).trim();
    if (!expanded) continue;
    if (/^[A-Za-z]:/.test(expanded)) continue;
    if (/^https?:\/\//i.test(expanded)) continue;
    if (/^[^/\s]+:[^\s]*$/.test(expanded)) return true;
  }
  return false;
}

function hasMutatingHttpFlags(bin: string, argTexts: readonly string[]): boolean {
  for (let i = 0; i < argTexts.length; i++) {
    const a = argTexts[i]!;
    if (
      a === '-d' ||
      a === '--data' ||
      a === '--data-raw' ||
      a === '--data-binary' ||
      a === '--data-urlencode' ||
      a === '-F' ||
      a === '--form' ||
      a === '-T' ||
      a === '--upload-file' ||
      a === '--post-data' ||
      a === '--post-file'
    ) {
      return true;
    }
    if (
      /^-(?:d|F|T).+/.test(a) ||
      /^--(?:data|data-raw|data-binary|data-urlencode|form|upload-file|post-data|post-file)=/.test(
        a,
      )
    ) {
      return true;
    }
    if (a === '-X' || a === '--request' || a === '--method') {
      const method = argTexts[i + 1]?.toUpperCase();
      if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
        return true;
      }
    }
    if (
      /^-X(POST|PUT|PATCH|DELETE)$/i.test(a) ||
      /^--(?:request|method)=(POST|PUT|PATCH|DELETE)$/i.test(a)
    ) {
      return true;
    }
    if ((bin === 'http' || bin === 'https') && /^(?:POST|PUT|PATCH|DELETE)$/i.test(a)) {
      return true;
    }
  }
  return false;
}

function classifyWriteTargetsReversibility(
  targets: readonly string[],
  currentCwd: string,
  initialCwd: string | undefined,
  vars: ReadonlyMap<string, string>,
): ReversibilityVerdict {
  const effectiveCwd = initialCwd && initialCwd.trim().length > 0 ? initialCwd : undefined;
  for (const rawTarget of targets) {
    const expanded = expandVariables(rawTarget, vars).trim();
    if (!expanded) continue;
    const resolved =
      !expanded.startsWith('/') &&
      !expanded.startsWith('~') &&
      currentCwd &&
      currentCwd !== effectiveCwd
        ? normalizePosixPath(`${currentCwd}/${expanded}`)
        : expanded;
    if (isSensitivePathText(expanded) || isSensitivePathText(resolved)) {
      return {
        level: 'local_state_change',
        reason: '修改工作区外或敏感文件',
        explicit: true,
      };
    }
    if (effectiveCwd && (isPathOutsideCwd(resolved, effectiveCwd) || isPathOutsideCwd(expanded, effectiveCwd))) {
      return {
        level: 'local_state_change',
        reason: '修改工作区外或敏感文件',
        explicit: true,
      };
    }
  }
  return {
    level: 'reversible_local',
    reason: '仅改本地工作区，可 Git 撤回',
    explicit: true,
  };
}

function classifySegmentReversibility(
  rawSegment: string,
  tokens: readonly RawToken[],
  currentCwd: string,
  initialCwd: string | undefined,
  vars: Map<string, string>,
  hasWriteRedirection: boolean,
  writeRedirTargets: readonly string[],
  depth = 0,
): ReversibilityVerdict {
  const bin = cmdBasename(tokens[0]!.text);
  const args = tokens.slice(1);
  const argTexts = args.map((a) => a.text);
  const expandedFull = expandVariables(rawSegment, vars);

  let redirVerdict: ReversibilityVerdict | undefined;
  if (hasWriteRedirection) {
    redirVerdict = classifyWriteTargetsReversibility(writeRedirTargets, currentCwd, initialCwd, vars);
  }

  const wrapWithRedir = (verdict: ReversibilityVerdict): ReversibilityVerdict =>
    worseVerdict(redirVerdict, verdict);

  // 1. Privilege escalation (`sudo` / `doas` / `su`): inspect inner command first
  if (bin === 'sudo' || bin === 'doas' || bin === 'su') {
    const { innerTokens } = unwrapPrivilegeTokens(tokens);
    if (innerTokens.length > 0) {
      const innerVerdict = classifySegmentReversibility(
        innerTokens.map((t) => t.raw).join(' '),
        innerTokens,
        currentCwd,
        initialCwd,
        vars,
        false,
        [],
        depth,
      );
      if (innerVerdict.level === 'irreversible_external') {
        return wrapWithRedir(innerVerdict);
      }
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '影响本地进程或系统配置',
      explicit: true,
    });
  }

  // 1b. Subshell wrappers (`sh -c`, `bash -lc`, `zsh -ec`, `dash -euo pipefail -c`, etc.)
  if (SHELL_WRAPPER_BINS.has(bin)) {
    const innerScript = extractShellWrapperCommand(tokens);
    if (innerScript !== undefined && depth < MAX_SHELL_UNWRAP_DEPTH) {
      const innerVerdict = classifyShellReversibilityRaw(
        innerScript,
        currentCwd,
        initialCwd,
        new Map(vars),
        depth + 1,
      );
      if (innerVerdict) {
        return wrapWithRedir(innerVerdict);
      }
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '可能改变本地状态',
      explicit: false,
    });
  }

  // 2. `rm`
  if (bin === 'rm') {
    const { recursive, force, targets: rmTargets } = extractRmFlagsAndTargets(args);
    if (recursive) {
      const onlyBuildCacheDirs =
        rmTargets.length > 0 &&
        rmTargets.every((t) => isLocalBuildOrCacheDir(t, currentCwd, initialCwd, vars));
      if (onlyBuildCacheDirs) {
        return wrapWithRedir({
          level: 'local_state_change',
          reason: '清理本地构建/依赖目录',
          explicit: true,
        });
      }
      const onlySingleRegularFiles =
        rmTargets.length > 0 &&
        rmTargets.every((t) => isSingleRegularWorkspaceFile(t, currentCwd, initialCwd, vars));
      if (onlySingleRegularFiles) {
        return wrapWithRedir({
          level: 'reversible_local',
          reason: '删除单个工作区文件，可 Git 撤回',
          explicit: true,
        });
      }
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: force ? '强制删除不可通过快照恢复' : '递归删除不可通过快照恢复',
        explicit: true,
      });
    }
    if (rmTargets.length === 0) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '可能改变本地状态',
        explicit: true,
      });
    }
    return wrapWithRedir(
      classifyWriteTargetsReversibility(rmTargets, currentCwd, initialCwd, vars),
    );
  }

  // 3. `git`
  if (bin === 'git') {
    const { subcommand: subcmd, subArgs, hadHelpOrVersionBeforeSubcmd } =
      parseGitCommandTokens(tokens);
    const subArgTexts = subArgs.map((a) => a.text);

    if (hadHelpOrVersionBeforeSubcmd) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }

    if (subcmd === 'push') {
      if (hasGitPushDryRun(subArgTexts)) {
        return wrapWithRedir({
          level: 'read_only',
          reason: '模拟推送（dry-run），无副作用',
          explicit: true,
        });
      }
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '远程推送，无法通过快照撤回',
        explicit: true,
      });
    }
    if (subcmd === 'send-email') {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '发送邮件补丁，产生外部副作用',
        explicit: true,
      });
    }
    if (subcmd === 'tag') {
      if (subArgTexts.some((a) => a === '-d' || a === '--delete')) {
        return wrapWithRedir({
          level: 'irreversible_external',
          reason: '删除 Git 标签，无法通过快照撤回',
          explicit: true,
        });
      }
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '修改 Git 分支/提交历史',
        explicit: true,
      });
    }
    if (subcmd === 'branch') {
      const isMutatingBranch = subArgTexts.some(
        (a) =>
          a === '-D' ||
          a === '-d' ||
          a === '--delete' ||
          a === '-m' ||
          a === '-M' ||
          a === '--move' ||
          a === '-c' ||
          a === '-C' ||
          a === '--copy',
      );
      return wrapWithRedir(
        isMutatingBranch
          ? {
              level: 'local_state_change',
              reason: '修改 Git 分支/提交历史',
              explicit: true,
            }
          : {
              level: 'read_only',
              reason: '纯只读或校验命令，无副作用',
              explicit: true,
            },
      );
    }
    if (subcmd === 'config') {
      const cfg = classifyGitConfig(subArgs);
      if (cfg.kind === 'read_only') {
        return wrapWithRedir({
          level: 'read_only',
          reason: '纯只读或校验命令，无副作用',
          explicit: true,
        });
      }
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '修改本地或全局 Git 配置',
        explicit: true,
      });
    }
    if (subcmd === 'remote') {
      const rem = classifyGitRemote(subArgs);
      if (rem.kind === 'read_only') {
        return wrapWithRedir({
          level: 'read_only',
          reason: '纯只读或校验命令，无副作用',
          explicit: true,
        });
      }
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '修改 Git 远端配置',
        explicit: true,
      });
    }
    if (GIT_LOCAL_MUTATION_SUBCMDS.has(subcmd)) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '修改 Git 分支/提交历史',
        explicit: true,
      });
    }
    if (GIT_READ_SUBCMDS.has(subcmd)) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '修改 Git 分支/提交历史',
      explicit: true,
    });
  }

  // 4. `gh` (GitHub CLI)
  if (bin === 'gh') {
    const { positionals } = parseSubcommandSkippingFlags(
      args,
      GH_GLOBAL_VALUE_FLAGS,
      GH_SHORT_ATTACHED_PREFIXES,
    );
    const sub1 = positionals[0] ?? '';
    const sub2 = positionals[1] ?? '';
    if (
      (sub1 === 'pr' &&
        ['create', 'merge', 'close', 'comment', 'edit', 'ready', 'reopen'].includes(sub2)) ||
      ((sub1 === 'release' || sub1 === 'issue') &&
        sub2 !== '' &&
        !['list', 'view', 'status'].includes(sub2)) ||
      (sub1 === 'repo' && ['delete', 'archive', 'rename', 'create', 'fork'].includes(sub2)) ||
      (sub1 === 'workflow' && ['run', 'enable', 'disable'].includes(sub2)) ||
      (sub1 === 'api' && hasMutatingHttpFlags('gh', argTexts))
    ) {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '触发远端协作平台变更，无法通过快照撤回',
        explicit: true,
      });
    }
    if (
      ['list', 'view', 'status', 'diff', 'checks'].includes(sub2) ||
      sub1 === 'status' ||
      (sub1 === 'auth' && sub2 === 'status') ||
      (sub1 === 'api' && !hasMutatingHttpFlags('gh', argTexts))
    ) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '可能改变本地状态',
      explicit: false,
    });
  }

  // 5. Publish / Release / Deploy / Cloud / Remote Transfer
  if (
    ((bin === 'npm' || bin === 'yarn' || bin === 'pnpm' || bin === 'cargo') &&
      argTexts[0] === 'publish') ||
    (bin === 'twine' && argTexts[0] === 'upload') ||
    (bin === 'gem' && argTexts[0] === 'push') ||
    (bin === 'mcak' && argTexts[0] === 'release')
  ) {
    if (
      (bin === 'npm' || bin === 'yarn' || bin === 'pnpm' || bin === 'cargo') &&
      argTexts[0] === 'publish' &&
      argTexts.includes('--dry-run')
    ) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '模拟发布（dry-run），无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'irreversible_external',
      reason: '触发发布/部署，产生外部副作用',
      explicit: true,
    });
  }

  if (bin === 'mcak') {
    const sub = argTexts[0] ?? '';
    if (sub === 'dev' || sub === 'signing' || sub === 'update') {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '影响本地进程或系统配置',
        explicit: true,
      });
    }
    if (sub === 'doctor') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
  }

  if (
    (bin === 'vercel' && (argTexts[0] === 'deploy' || argTexts.includes('--prod'))) ||
    ((bin === 'netlify' ||
      bin === 'fly' ||
      bin === 'flyctl' ||
      bin === 'firebase' ||
      bin === 'serverless' ||
      bin === 'sls') &&
      argTexts[0] === 'deploy') ||
    (bin === 'wrangler' && (argTexts[0] === 'deploy' || argTexts[0] === 'publish')) ||
    ((bin === 'terraform' || bin === 'tofu') &&
      (argTexts[0] === 'apply' || argTexts[0] === 'destroy')) ||
    (bin === 'helm' &&
      ['install', 'upgrade', 'uninstall', 'delete'].includes(argTexts[0] ?? ''))
  ) {
    return wrapWithRedir({
      level: 'irreversible_external',
      reason: '触发发布/部署，产生外部副作用',
      explicit: true,
    });
  }

  if (bin === 'kubectl') {
    const { subcommand: sub } = parseSubcommandSkippingFlags(
      args,
      KUBECTL_VALUE_FLAGS,
      KUBECTL_SHORT_ATTACHED_PREFIXES,
    );
    if (KUBECTL_MUTATING_SUBCMDS.has(sub) && hasKubectlDryRun(argTexts)) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '模拟校验（dry-run），无副作用',
        explicit: true,
      });
    }
    if (KUBECTL_MUTATING_SUBCMDS.has(sub)) {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '变更 Kubernetes 集群资源，不可快照撤回',
        explicit: true,
      });
    }
    if (KUBECTL_READ_SUBCMDS.has(sub)) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '影响本地进程或系统配置',
      explicit: true,
    });
  }

  if (bin === 'aws') {
    const positionals = extractNonFlagArgs(args);
    const service = positionals[0] ?? '';
    const sub = positionals[1] ?? '';
    const isS3Mut = service === 's3' && ['cp', 'mv', 'rm', 'sync'].includes(sub);
    const isMutVerb = positionals.some((p) =>
      /^(?:put|delete|create|update|terminate|deploy)(?:-|$)/i.test(p),
    );
    if (isS3Mut || isMutVerb) {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '触发发布/部署，产生外部副作用',
        explicit: true,
      });
    }
  }

  if (bin === 'gcloud') {
    const positionals = extractNonFlagArgs(args);
    if (positionals.some((p) => /^(?:deploy|delete|create|update)$/i.test(p))) {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '触发发布/部署，产生外部副作用',
        explicit: true,
      });
    }
  }

  if (bin === 'docker' || bin === 'docker-compose' || bin === 'podman') {
    const { subcommand: sub } = parseSubcommandSkippingFlags(args, DOCKER_GLOBAL_VALUE_FLAGS);
    if (sub === 'push') {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '触发发布/部署，产生外部副作用',
        explicit: true,
      });
    }
    if (sub === 'ps' || sub === 'images' || sub === 'logs' || sub === 'inspect') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '影响本地进程或系统配置',
      explicit: true,
    });
  }

  if (bin === 'scp' || bin === 'rsync') {
    if (hasRemoteHostTarget(args, vars)) {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '向远端主机传输文件，产生外部副作用',
        explicit: true,
      });
    }
    const positionals = extractNonFlagArgs(args);
    const dest = positionals.length > 0 ? [positionals[positionals.length - 1]!] : [];
    return wrapWithRedir(
      classifyWriteTargetsReversibility(dest, currentCwd, initialCwd, vars),
    );
  }

  // 6. Mutating HTTP (`curl`, `wget`, `mtcurl`, `http`, `https`)
  if (bin === 'curl' || bin === 'wget' || bin === 'mtcurl' || bin === 'http' || bin === 'https') {
    if (hasMutatingHttpFlags(bin, argTexts)) {
      if (hasOnlyLocalhostHttpTargets(args)) {
        return wrapWithRedir({
          level: 'local_state_change',
          reason: '向本地服务提交请求',
          explicit: true,
        });
      }
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '向外部接口提交变更请求',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '可能改变本地状态',
      explicit: false,
    });
  }

  // 7. Database mutation (`psql`, `mysql`, `sqlite3`, `mongosh`, `redis-cli`, `prisma`, `drizzle-kit`)
  if (DB_CLI_BINS.has(bin) && DB_MUTATION_RE.test(maskSqlSingleQuotedLiterals(expandedFull))) {
    return wrapWithRedir({
      level: 'irreversible_external',
      reason: '数据库写操作，不可快照撤回',
      explicit: true,
    });
  }

  if (
    (bin === 'prisma' &&
      ((argTexts[0] === 'migrate' && argTexts[1] === 'deploy') ||
        (argTexts[0] === 'db' && argTexts[1] === 'push'))) ||
    (bin === 'drizzle-kit' && argTexts[0] === 'push')
  ) {
    return wrapWithRedir({
      level: 'irreversible_external',
      reason: '数据库写操作，不可快照撤回',
      explicit: true,
    });
  }

  // 8. Package / Environment managers
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    const sub = argTexts[0] ?? '';
    if (
      sub === 'install' ||
      sub === 'i' ||
      sub === 'add' ||
      sub === 'remove' ||
      sub === 'rm' ||
      sub === 'uninstall' ||
      sub === 'ci' ||
      sub === 'update' ||
      sub === 'upgrade'
    ) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '变更本地依赖或环境状态',
        explicit: true,
      });
    }
    if ((sub === 'exec' || sub === 'dlx') && argTexts.length > 1) {
      const unwrapped = unwrapRunnerPackageTool(bin, args.slice(1));
      if (unwrapped) {
        const syntheticTokens: RawToken[] = [
          { text: unwrapped.toolBase, raw: unwrapped.toolBase, wasQuoted: false },
          ...unwrapped.toolArgs,
        ];
        return wrapWithRedir(
          classifySegmentReversibility(
            syntheticTokens.map((t) => t.raw).join(' '),
            syntheticTokens,
            currentCwd,
            initialCwd,
            vars,
            false,
            [],
            depth,
          ),
        );
      }
    }
    if (
      (bin === 'yarn' || bin === 'pnpm' || bin === 'bun') &&
      (cmdBasename(sub) === 'eslint' || cmdBasename(sub) === 'prettier')
    ) {
      return wrapWithRedir(
        classifySegmentReversibility(
          tokens
            .slice(1)
            .map((t) => t.raw)
            .join(' '),
          tokens.slice(1),
          currentCwd,
          initialCwd,
          vars,
          false,
          [],
          depth,
        ),
      );
    }
    if (
      (bin === 'pnpm' || bin === 'yarn') &&
      argTexts[0] === 'prisma' &&
      ((argTexts[1] === 'migrate' && argTexts[2] === 'deploy') ||
        (argTexts[1] === 'db' && argTexts[2] === 'push'))
    ) {
      return wrapWithRedir({
        level: 'irreversible_external',
        reason: '数据库写操作，不可快照撤回',
        explicit: true,
      });
    }
    if (
      sub === 'test' ||
      sub === 't' ||
      (sub === 'run' && argTexts[1] !== undefined && SAFE_SCRIPT_NAME_RE.test(argTexts[1]))
    ) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '可能改变本地状态',
      explicit: false,
    });
  }

  if (bin === 'npx' || bin === 'bunx') {
    const unwrapped = unwrapRunnerPackageTool(bin, args);
    if (unwrapped) {
      const syntheticTokens: RawToken[] = [
        { text: unwrapped.toolBase, raw: unwrapped.toolBase, wasQuoted: false },
        ...unwrapped.toolArgs,
      ];
      return wrapWithRedir(
        classifySegmentReversibility(
          syntheticTokens.map((t) => t.raw).join(' '),
          syntheticTokens,
          currentCwd,
          initialCwd,
          vars,
          false,
          [],
          depth,
        ),
      );
    }
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '可能改变本地状态',
      explicit: false,
    });
  }

  if (bin === 'brew') {
    const sub = argTexts[0] ?? '';
    if (sub === 'install' || sub === 'uninstall' || sub === 'upgrade' || sub === 'reinstall') {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '变更本地依赖或环境状态',
        explicit: true,
      });
    }
    if (sub === 'list' || sub === 'info' || sub === 'search') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
  }

  if (bin === 'pip' || bin === 'pip3' || bin === 'uv' || bin === 'poetry') {
    const sub = argTexts[0] ?? '';
    const sub2 = argTexts[1] ?? '';
    if (
      sub === 'install' ||
      sub === 'uninstall' ||
      sub === 'add' ||
      sub === 'remove' ||
      sub === 'sync' ||
      (bin === 'uv' && sub === 'pip' && (sub2 === 'install' || sub2 === 'uninstall'))
    ) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '变更本地依赖或环境状态',
        explicit: true,
      });
    }
    if (sub === 'list' || sub === 'show' || sub === 'freeze') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
  }

  if (bin === 'pod') {
    const sub = argTexts[0] ?? '';
    if (sub === 'install' || sub === 'update') {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '变更本地依赖或环境状态',
        explicit: true,
      });
    }
  }

  if (bin === 'cargo') {
    const sub = argTexts[0] ?? '';
    if (sub === 'install' || sub === 'add' || sub === 'remove' || sub === 'update') {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '变更本地依赖或环境状态',
        explicit: true,
      });
    }
    if (sub === 'test' || sub === 'check' || sub === 'build') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
  }

  if (bin === 'swift') {
    const sub = argTexts[0] ?? '';
    const sub2 = argTexts[1] ?? '';
    if (sub === 'package' && (sub2 === 'update' || sub2 === 'resolve' || sub2 === 'reset')) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '变更本地依赖或环境状态',
        explicit: true,
      });
    }
    if (sub === 'test' || sub === 'build') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
  }

  if (bin === 'go') {
    const sub = argTexts[0] ?? '';
    if (sub === 'test' || sub === 'check' || sub === 'build' || sub === 'vet') {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
  }

  // 9. OS / Process / Daemon / Signing
  if (OS_LOCAL_STATE_BINS.has(bin) || (bin === 'defaults' && (argTexts[0] === 'write' || argTexts[0] === 'delete'))) {
    return wrapWithRedir({
      level: 'local_state_change',
      reason: '影响本地进程或系统配置',
      explicit: true,
    });
  }

  // 10. Local workspace file edits / formatters / generators
  if (bin === 'sed' || bin === 'gsed') {
    const isInPlace = argTexts.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place');
    if (isInPlace) {
      const targets = extractSedInPlaceTargets(args);
      return wrapWithRedir(
        classifyWriteTargetsReversibility(targets, currentCwd, initialCwd, vars),
      );
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  if (bin === 'perl' || bin === 'ruby') {
    const isInPlace = argTexts.some(
      (a) => a === '-i' || /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'),
    );
    if (isInPlace) {
      const targets = extractPerlOrRubyInPlaceTargets(args);
      return wrapWithRedir(
        classifyWriteTargetsReversibility(targets, currentCwd, initialCwd, vars),
      );
    }
  }

  if (bin === 'prettier') {
    const isMutating = argTexts.includes('--write') || argTexts.includes('-w');
    if (isMutating) {
      return wrapWithRedir(
        classifyWriteTargetsReversibility(extractNonFlagArgs(args), currentCwd, initialCwd, vars),
      );
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  if (bin === 'eslint') {
    if (argTexts.includes('--fix')) {
      return wrapWithRedir(
        classifyWriteTargetsReversibility(extractNonFlagArgs(args), currentCwd, initialCwd, vars),
      );
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  if (bin === 'ruff') {
    if (argTexts.includes('--fix') || argTexts[0] === 'format') {
      return wrapWithRedir(
        classifyWriteTargetsReversibility(extractNonFlagArgs(args), currentCwd, initialCwd, vars),
      );
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  if (bin === 'gofmt') {
    if (argTexts.includes('-w')) {
      return wrapWithRedir(
        classifyWriteTargetsReversibility(extractNonFlagArgs(args), currentCwd, initialCwd, vars),
      );
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  if (bin === 'swiftformat') {
    if (argTexts.includes('--lint')) {
      return wrapWithRedir({
        level: 'read_only',
        reason: '纯只读或校验命令，无副作用',
        explicit: true,
      });
    }
    return wrapWithRedir(
      classifyWriteTargetsReversibility(extractNonFlagArgs(args), currentCwd, initialCwd, vars),
    );
  }

  if (
    bin === 'mkdir' ||
    bin === 'touch' ||
    bin === 'cp' ||
    bin === 'mv' ||
    bin === 'ln' ||
    bin === 'tee' ||
    bin === 'patch' ||
    bin === 'apply_patch' ||
    bin === 'truncate'
  ) {
    const fileArgs = extractNonFlagArgs(args);
    const writeTargets = bin === 'cp' && fileArgs.length > 0 ? [fileArgs[fileArgs.length - 1]!] : fileArgs;
    return wrapWithRedir(
      classifyWriteTargetsReversibility(writeTargets, currentCwd, initialCwd, vars),
    );
  }

  // 11. `find`
  if (bin === 'find') {
    if (argTexts.includes('-delete')) {
      const searchPaths = extractNonFlagArgs(args).filter((a) => !a.startsWith('(') && a !== '!');
      const onlyBuildCache =
        searchPaths.length > 0 &&
        searchPaths.every((p) => isLocalBuildOrCacheDir(p, currentCwd, initialCwd, vars));
      return wrapWithRedir(
        onlyBuildCache
          ? {
              level: 'local_state_change',
              reason: '清理本地构建/依赖目录',
              explicit: true,
            }
          : {
              level: 'irreversible_external',
              reason: '强制删除不可通过快照恢复',
              explicit: true,
            },
      );
    }
    if (argTexts.some((a) => a === '-exec' || a === '-execdir' || a === '-ok')) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '可能改变本地状态',
        explicit: false,
      });
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  if (AWK_BINS.has(bin)) {
    const awkInfo = analyzeAwkCommand(args);
    if (awkInfo.hasSystemCall) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '在 awk 中执行外部系统命令',
        explicit: false,
      });
    }
    if (awkInfo.hasPipeGetline || (awkInfo.hasOutputRedirect && awkInfo.writeTargets.length === 0)) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '在 awk 中执行管道命令或重定向输出',
        explicit: true,
      });
    }
    if (awkInfo.hasInPlace || awkInfo.hasOutputRedirect) {
      if (awkInfo.writeTargets.length === 0) {
        return wrapWithRedir({
          level: 'local_state_change',
          reason: '原地修改或重定向写入文件',
          explicit: true,
        });
      }
      return wrapWithRedir(
        classifyWriteTargetsReversibility(awkInfo.writeTargets, currentCwd, initialCwd, vars),
      );
    }
    if (isSensitivePathText(expandedFull)) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '读取敏感路径文件',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  // 12. Pure read / test / check commands
  if (
    PURE_READ_ONLY_CMDS.has(bin) ||
    bin === 'vitest' ||
    bin === 'jest' ||
    bin === 'pytest' ||
    bin === 'tsc' ||
    ((bin === 'python' || bin === 'python3') &&
      argTexts[0] === '-m' &&
      (argTexts[1] === 'pytest' || argTexts[1] === 'unittest')) ||
    (bin === 'node' &&
      (argTexts.includes('--test') || argTexts.includes('--check') || argTexts.includes('-c')))
  ) {
    if (isSensitivePathText(expandedFull)) {
      return wrapWithRedir({
        level: 'local_state_change',
        reason: '读取敏感路径文件',
        explicit: true,
      });
    }
    return wrapWithRedir({
      level: 'read_only',
      reason: '纯只读或校验命令，无副作用',
      explicit: true,
    });
  }

  // 13. Ambiguous command (let caller combine with parsed.risk fallback)
  return wrapWithRedir({
    level: 'local_state_change',
    reason: '可能改变本地状态',
    explicit: false,
  });
}

export function finalizeReversibility(
  level: ApprovalReversibility,
  reason: string,
  hasActiveWaveCheckpoint?: boolean,
): { readonly reversibility: ApprovalReversibility; readonly reversibilityReason: string } {
  if (level === 'reversible_local' && hasActiveWaveCheckpoint === true) {
    return {
      reversibility: 'reversible_snapshot',
      reversibilityReason: '已建本轮快照，可一键回退',
    };
  }
  return {
    reversibility: level,
    reversibilityReason: reason,
  };
}

function classifyShellReversibilityRaw(
  command: string,
  initialCurrentCwd: string,
  initialCwd: string | undefined,
  vars: Map<string, string>,
  depth: number,
  state?: { sawAmbiguousSegment: boolean },
): ReversibilityVerdict | undefined {
  let currentCwd = initialCurrentCwd;
  const statements = splitStatements(command);
  let worst: ReversibilityVerdict | undefined;

  const substitutions = extractCommandSubstitutions(command);
  if (substitutions.length > 0 || hasCommandSubstitution(command)) {
    const onlySafeTempSubs = hasOnlySafeTempSubstitutions(command);
    if (!onlySafeTempSubs) {
      if (state) state.sawAmbiguousSegment = true;
      worst = worseVerdict(worst, {
        level: 'local_state_change',
        reason: '可能改变本地状态',
        explicit: false,
      });
      if (depth < MAX_SHELL_UNWRAP_DEPTH) {
        for (const subCmd of substitutions) {
          const subVerdict = classifyShellReversibilityRaw(
            subCmd,
            currentCwd,
            initialCwd,
            new Map(vars),
            depth + 1,
            state,
          );
          if (subVerdict) {
            worst = worseVerdict(worst, subVerdict);
          }
        }
      }
    }
  }

  for (const stmt of statements) {
    const pipeSegments = splitPipeSegments(stmt);
    if (pipeSegments.length === 0) continue;

    if (statementExecutesRemotePipeScript(pipeSegments, vars)) {
      worst = worseVerdict(worst, {
        level: 'irreversible_external',
        reason: '下载并直接执行远程脚本，不可撤回',
        explicit: true,
      });
    }

    for (const seg of pipeSegments) {
      const rawTokens = tokenizeSegment(seg);
      if (rawTokens.length === 0) continue;

      const { cleanTokens, writeTargets, hasNonNullWriteRedir } = extractRedirections(rawTokens);
      const { tokens, isPureAssignmentOrSet } = stripHarmlessPrefixes(cleanTokens, vars, true);
      if (isPureAssignmentOrSet || tokens.length === 0) continue;

      const firstBin = cmdBasename(tokens[0]!.text);
      if (firstBin === 'cd' || firstBin === 'pushd' || firstBin === 'popd') {
        const dirArg = tokens[1]?.text;
        if (dirArg) {
          const expandedDir = expandVariables(dirArg, vars);
          currentCwd = resolvePathForTmpCheck(expandedDir, currentCwd || '/');
        }
        continue;
      }

      const segVerdict = classifySegmentReversibility(
        seg,
        tokens,
        currentCwd,
        initialCwd,
        vars,
        hasNonNullWriteRedir,
        writeTargets,
        depth,
      );
      if (!segVerdict.explicit && state) {
        state.sawAmbiguousSegment = true;
      }
      worst = worseVerdict(worst, segVerdict);
    }
  }

  return worst;
}

export function classifyShellReversibility(
  command: string,
  parsed: ParsedCommandResult,
  initialCwd?: string,
  hasActiveWaveCheckpoint?: boolean,
): { readonly reversibility: ApprovalReversibility; readonly reversibilityReason: string } {
  const vars = new Map<string, string>();
  const currentCwd = initialCwd && initialCwd.trim().length > 0 ? initialCwd.trim() : '';
  const state = { sawAmbiguousSegment: false };
  const worst = classifyShellReversibilityRaw(command, currentCwd, initialCwd, vars, 0, state);
  const sawAmbiguousSegment = state.sawAmbiguousSegment;

  if (!worst) {
    if (parsed.risk === 'high') {
      return finalizeReversibility(
        'irreversible_external',
        '高风险操作，建议确认可否撤回',
        hasActiveWaveCheckpoint,
      );
    }
    if (parsed.risk === 'low') {
      return finalizeReversibility('read_only', '纯只读或校验命令，无副作用', hasActiveWaveCheckpoint);
    }
    return finalizeReversibility('local_state_change', '可能改变本地状态', hasActiveWaveCheckpoint);
  }

  if (
    parsed.risk === 'high' &&
    sawAmbiguousSegment &&
    REVERSIBILITY_SEVERITY[worst.level] < REVERSIBILITY_SEVERITY.irreversible_external
  ) {
    return finalizeReversibility(
      'irreversible_external',
      '高风险操作，建议确认可否撤回',
      hasActiveWaveCheckpoint,
    );
  }

  return finalizeReversibility(worst.level, worst.reason, hasActiveWaveCheckpoint);
}

// ============================================================================
// Public Pure API
// ============================================================================

/**
 * Deterministically analyzes a tool approval request into a structured `ApprovalDecisionBrief`.
 */
export function analyzeApprovalRequest(input: AnalyzeApprovalInput): ApprovalDecisionBrief {
  const normalizedTool = input.toolName.trim().toLowerCase();
  const rawCommand = input.command?.trim() ?? '';

  // 1. Non-shell tools (priority handling)
  if (EXIT_PLAN_TOOL_NAMES.has(normalizedTool)) {
    return {
      riskLevel: 'low',
      headline: '确认执行规划方案',
      factors: ['规划确认'],
      targets: [],
      riskHighlights: [],
      allowPattern: undefined,
      reversibility: 'read_only',
      reversibilityReason: '纯只读，无副作用',
    };
  }

  if (READ_TOOL_NAMES.has(normalizedTool)) {
    return {
      riskLevel: 'low',
      headline: '读取或检索项目文件',
      factors: ['纯只读'],
      targets: extractNonShellTargets(rawCommand),
      riskHighlights: [],
      reversibility: 'read_only',
      reversibilityReason: '纯只读，无副作用',
    };
  }

  if (isWriteToolName(normalizedTool)) {
    const contextText = [rawCommand, input.reason ?? '', ...(input.targetPaths ?? [])].join(' ');
    const isSensitive = isSensitivePathText(contextText);
    const isProtectedRule = !isSensitive && isProtectedRulePathText(contextText);
    const isTestAssertionStrip = /净删减.*断言|删减.*测试断言|test_assertions_stripped/u.test(
      contextText,
    );
    const isTestFileDelete = /删除测试文件|test_file_deleted/u.test(contextText);
    const isCheckSuppression =
      /类型抑制|跳过测试标记|check_suppression_or_test_skip/u.test(contextText);
    const writeTargets = [
      ...extractWriteToolTargetCandidates(rawCommand, input.reason, input.targetPaths),
    ];
    const isRawInternalMcpName = /^mcp_[a-z0-9_-]+$/iu.test(rawCommand);
    const displayTargets =
      rawCommand.length > 0 && !isRawInternalMcpName
        ? extractNonShellTargets(rawCommand)
        : (input.targetPaths ?? []).slice(0, 3);
    const safeRiskHighlight =
      rawCommand.length > 0 && !isRawInternalMcpName ? [truncateHighlight(rawCommand)] : [];
    const isOutsideWorkspace =
      input.cwd !== undefined &&
      input.cwd.trim().length > 0 &&
      writeTargets.some((target) => isPathOutsideCwd(target, input.cwd));
    const reversibilityInfo =
      isSensitive || isProtectedRule || isOutsideWorkspace
        ? finalizeReversibility(
            'local_state_change',
            isProtectedRule ? '修改受保护的规则文件' : '修改工作区外或敏感文件',
            input.hasActiveWaveCheckpoint,
          )
        : finalizeReversibility(
            'reversible_local',
            '仅改本地工作区，可 Git 撤回',
            input.hasActiveWaveCheckpoint,
          );
    const baseBrief: ApprovalDecisionBrief = isSensitive
      ? {
          riskLevel: 'high',
          headline: '修改敏感配置或系统文件',
          factors: ['敏感路径', '写入文件'],
          targets: displayTargets,
          riskHighlights: safeRiskHighlight,
          ...reversibilityInfo,
        }
      : isProtectedRule
        ? {
            riskLevel: 'high',
            headline: '修改受保护的规则文件',
            factors: ['受保护规则', '写入文件'],
            targets: displayTargets,
            riskHighlights:
              safeRiskHighlight.length > 0
                ? safeRiskHighlight
                : displayTargets.slice(0, 1).map((t) => truncateHighlight(t)),
            ...reversibilityInfo,
          }
        : isTestAssertionStrip
          ? {
              riskLevel: 'medium',
              headline: '删减测试断言',
              factors: ['测试文件', '删减断言'],
              targets: displayTargets,
              riskHighlights: [],
              ...reversibilityInfo,
            }
          : isTestFileDelete
            ? {
                riskLevel: 'high',
                headline: '删除测试文件',
                factors: ['测试文件', '删除文件'],
                targets: displayTargets,
                riskHighlights: [],
                ...reversibilityInfo,
              }
            : isCheckSuppression
              ? {
                  riskLevel: 'medium',
                  headline: '跳过测试或抑制类型检查',
                  factors: ['弱化校验', '写入文件'],
                  targets: displayTargets,
                  riskHighlights: [],
                  ...reversibilityInfo,
                }
              : {
                  riskLevel: 'medium',
                  headline: '修改工作区文件',
                  factors: ['修改工作区'],
                  targets: displayTargets,
                  riskHighlights: safeRiskHighlight,
                  ...reversibilityInfo,
                };
    return applyApprovalPeerConflicts(baseBrief, input);
  }

  if (WEB_READ_TOOL_NAMES.has(normalizedTool)) {
    return {
      riskLevel: 'low',
      headline: '访问外部网页检索信息',
      factors: ['外网只读'],
      targets: extractNonShellTargets(rawCommand),
      riskHighlights: [],
      reversibility: 'read_only',
      reversibilityReason: '纯只读，无副作用',
    };
  }

  // 2. Shell / Bash / Default tool handling
  if (!SHELL_TOOL_NAMES.has(normalizedTool) && !rawCommand) {
    const baseBrief: ApprovalDecisionBrief = {
      riskLevel: 'medium',
      headline: `执行 ${input.toolName.trim()} 工具操作`,
      factors: ['工具调用'],
      targets: [],
      riskHighlights: [],
      reversibility: 'local_state_change',
      reversibilityReason: '工具调用可能改变本地状态',
    };
    return applyApprovalPeerConflicts(baseBrief, input);
  }

  if (!rawCommand) {
    return {
      riskLevel: 'medium',
      headline: '执行命令行操作',
      factors: ['待确认'],
      targets: [],
      riskHighlights: [],
      reversibility: 'local_state_change',
      reversibilityReason: '待确认命令行副作用',
    };
  }

  const parsed = analyzeShellCommand(rawCommand, input.cwd);
  const headline = buildShellHeadline(parsed);
  const denyRuleSuggestion = buildDenyRuleSuggestion(rawCommand, parsed);
  const reversibilityInfo = classifyShellReversibility(
    rawCommand,
    parsed,
    input.cwd,
    input.hasActiveWaveCheckpoint,
  );

  const baseBrief: ApprovalDecisionBrief = {
    riskLevel: parsed.risk,
    headline,
    factors: parsed.factors,
    targets: parsed.targets,
    riskHighlights: parsed.highlights,
    ...(parsed.allowPattern ? { allowPattern: parsed.allowPattern } : {}),
    ...(denyRuleSuggestion ? { denyRuleSuggestion } : {}),
    ...reversibilityInfo,
  };
  return applyApprovalPeerConflicts(baseBrief, input);
}

/**
 * Checks whether an incoming approval request safely matches a session `always_allow` rule.
 *
 * Security invariant: ALWAYS runs `analyzeApprovalRequest(input)` first and returns `false`
 * immediately if `brief.riskLevel !== 'low'`, preventing compound command smuggling such as
 * `npx vitest run && rm -rf src` from matching `npx vitest *`.
 */
export function matchesAllowPattern(
  input: { readonly toolName: string; readonly command?: string; readonly cwd?: string },
  ruleToolName: string,
  pattern: string,
): boolean {
  if (input.toolName.trim().toLowerCase() !== ruleToolName.trim().toLowerCase()) {
    return false;
  }

  const brief = analyzeApprovalRequest(input);
  if (brief.riskLevel !== 'low') {
    return false;
  }

  const normalizedPattern = pattern.trim().replace(/\s+/g, ' ');
  if (!normalizedPattern) return false;

  if (normalizedPattern.endsWith(' *')) {
    return brief.allowPattern?.pattern === normalizedPattern;
  }

  const normalizedCommand = (input.command ?? '').trim().replace(/\s+/g, ' ');
  return normalizedCommand.length > 0 && normalizedCommand === normalizedPattern;
}

// ============================================================================
// Deterministic Command Highlight Spans (UTF-16 [start, end))
// ============================================================================

const HIGHLIGHT_EXEC_HEREDOC_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
]);

const HIGHLIGHT_PROSE_FLAG_RE =
  /(^|[\s])(-m|--message|--body|--title|--notes|--comment|--description|--prompt|--summary)(\s+|=)("((?:\\.|[^"\\])*)"|'([^']*)')/gu;

const HIGHLIGHT_DEFAULT_PATTERNS: Readonly<
  Record<
    'command_guard' | 'headless_git' | 'git_push_release' | 'dangerous_command' | 'security_guard' | 'immune_guard',
    readonly RegExp[]
  >
> = {
  command_guard: [
    /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*|--recursive)\b[^;&|\n]*/giu,
    /\bgit\s+reset\s+--hard\b[^;&|\n]*/giu,
    /\bgit\s+clean\s+(?:-[A-Za-z]*f|--force)\b[^;&|\n]*/giu,
    /\bgit\s+push\b[^;&|\n]*(?:--force(?:-with-lease)?|-f\b|--delete\b|-d\b|--mirror\b|\+[^\s]+|:[^\s]+)/giu,
    /\b(?:sudo|doas)\b[^;&|\n]*/giu,
    /\bchmod\s+(?:-[A-Za-z]+\s+)*[0-7]*777\b[^;&|\n]*/giu,
    /\bkill(?:all)?\s+(?:-[A-Za-z]*9|-SIGKILL|-KILL)\b[^;&|\n]*/giu,
  ],
  dangerous_command: [
    /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*|--recursive)\b[^;&|\n]*/giu,
    /\bgit\s+reset\s+--hard\b[^;&|\n]*/giu,
    /\bgit\s+clean\s+(?:-[A-Za-z]*f|--force)\b[^;&|\n]*/giu,
    /\bgit\s+push\b[^;&|\n]*(?:--force(?:-with-lease)?|-f\b|--delete\b|-d\b|--mirror\b|\+[^\s]+|:[^\s]+)/giu,
    /\b(?:sudo|doas)\b[^;&|\n]*/giu,
    /\bchmod\s+(?:-[A-Za-z]+\s+)*[0-7]*777\b[^;&|\n]*/giu,
    /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b[^;&|\n]*/giu,
  ],
  headless_git: [
    /\bgit\s+(?:push|reset\s+--hard|clean\s+-[A-Za-z]*f|rebase|merge|cherry-pick|branch\s+-D)\b[^;&|\n]*/giu,
  ],
  git_push_release: [
    /\bgit\s+push\b[^;&|\n]*/giu,
    /\bmcak\s+release\b[^;&|\n]*/giu,
    /\bnpm\s+publish\b[^;&|\n]*/giu,
  ],
  security_guard: [
    /(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+|\/root)\/\.(?:ssh|aws|netrc|kube)\S*/giu,
    /(?:^|[\s'"=@<])\.ssh\/\S*/giu,
    /(?:^|[/\s'"@<])\.env(?:\.[A-Za-z0-9_.-]+)?/giu,
    /\bsecurity\s+(?:find-generic-password|find-internet-password|dump-keychain)\b[^;&|\n]*/giu,
    /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY)\b/giu,
  ],
  immune_guard: [
    /\brm\s+(?:-[A-Za-z]*r[A-Za-z]*|--recursive)\b[^;&|\n]*/giu,
    /\bgit\s+(?:reset\s+--hard|push\b[^;&|\n]*(?:--force|-f\b))\b[^;&|\n]*/giu,
  ],
};

function isHighlightCommentStart(input: string, index: number): boolean {
  if (input[index] !== '#') return false;
  if (index === 0) return true;
  const prev = input[index - 1]!;
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === '\n' ||
    prev === '\r' ||
    prev === ';' ||
    prev === '&' ||
    prev === '|' ||
    prev === '(' ||
    prev === ')'
  );
}

function locateHighlightableSegmentSpans(command: string): ApprovalCommandHighlightSpan[] {
  const spans: ApprovalCommandHighlightSpan[] = [];
  const n = command.length;
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean; readonly keepBody: boolean }> = [];
  let lineStart = 0;

  const pushSeg = (end: number): void => {
    if (end > segStart) {
      const slice = command.slice(segStart, end);
      if (slice.trim().length > 0) {
        spans.push({ start: segStart, end });
      }
    }
    segStart = end;
  };

  let i = 0;
  while (i < n) {
    // Handle heredoc body lines before normal scanning
    if (pendingHeredocs.length > 0 && i === lineStart) {
      const lineEndIdx = command.indexOf('\n', i);
      const eol = lineEndIdx >= 0 ? lineEndIdx : n;
      const rawLine = command.slice(i, eol);
      const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const cur = pendingHeredocs[0]!;
      const candidate = cur.stripTabs ? lineNoCr.replace(/^\t+/u, '') : lineNoCr;
      if (candidate === cur.delimiter) {
        pendingHeredocs.shift();
        segStart = lineEndIdx >= 0 ? lineEndIdx + 1 : n;
      } else if (!cur.keepBody) {
        segStart = lineEndIdx >= 0 ? lineEndIdx + 1 : n;
      }
      if (!cur.keepBody || candidate === cur.delimiter) {
        i = lineEndIdx >= 0 ? lineEndIdx + 1 : n;
        lineStart = i;
        continue;
      }
    }

    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      if (ch === '\n') lineStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      if (command[i + 1] === '\n') lineStart = i + 2;
      i += 2;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      if (ch === '\n') lineStart = i + 1;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === '`') inBacktick = true;
      if (ch === '\n') lineStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      i += 1;
      continue;
    }
    if (isHighlightCommentStart(command, i)) {
      pushSeg(i);
      const lineEndIdx = command.indexOf('\n', i);
      const eol = lineEndIdx >= 0 ? lineEndIdx + 1 : n;
      segStart = eol;
      lineStart = eol;
      i = eol;
      continue;
    }
    // Detect heredoc operator `<<` / `<<-`
    if (ch === '<' && command[i + 1] === '<' && command[i - 1] !== '<' && command[i + 2] !== '<') {
      const stripTabs = command[i + 2] === '-';
      let j = stripTabs ? i + 3 : i + 2;
      while (j < n && (command[j] === ' ' || command[j] === '\t')) j += 1;
      let delim = '';
      let dSingle = false;
      let dDouble = false;
      while (j < n) {
        const dc = command[j]!;
        if (dSingle) {
          if (dc === "'") dSingle = false;
          else delim += dc;
          j += 1;
          continue;
        }
        if (dDouble) {
          if (dc === '"') dDouble = false;
          else delim += dc;
          j += 1;
          continue;
        }
        if (dc === ' ' || dc === '\t' || dc === '\r' || dc === '\n' || dc === ';' || dc === '&' || dc === '|' || dc === '<' || dc === '>') {
          break;
        }
        if (dc === "'") {
          dSingle = true;
          j += 1;
          continue;
        }
        if (dc === '"') {
          dDouble = true;
          j += 1;
          continue;
        }
        if (dc === '\\' && j + 1 < n) {
          delim += command[j + 1]!;
          j += 2;
          continue;
        }
        delim += dc;
        j += 1;
      }
      if (delim.length > 0) {
        const headerSeg = command.slice(segStart, i).trim();
        const headerTokens = tokenizeShellSegment(headerSeg);
        const headBin = headerTokens.length > 0 ? shellCommandBasename(headerTokens[0]!.text) : '';
        pendingHeredocs.push({
          delimiter: delim,
          stripTabs,
          keepBody: HIGHLIGHT_EXEC_HEREDOC_BINS.has(headBin),
        });
      }
      i = j;
      continue;
    }

    const next = command[i + 1];
    const prev = i > 0 ? command[i - 1] : '';
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|') || (ch === '|' && next === '&')) {
      pushSeg(i);
      segStart = i + 2;
      i += 2;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushSeg(i);
      segStart = i + 1;
      if (ch === '\n') lineStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === '|' && next !== '|' && prev !== '|' && prev !== '>') {
      pushSeg(i);
      segStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === '&' && next !== '>' && prev !== '>' && prev !== '<' && prev !== '|') {
      pushSeg(i);
      segStart = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }

  pushSeg(n);
  return spans;
}

function maskProseFlagValuesPreservingLength(segText: string): string {
  HIGHLIGHT_PROSE_FLAG_RE.lastIndex = 0;
  return segText.replace(
    HIGHLIGHT_PROSE_FLAG_RE,
    (
      _full,
      prefix: string,
      flag: string,
      sep: string,
      quoted: string,
    ): string => {
      const q = quoted[0]!;
      const innerLen = Math.max(0, quoted.length - 2);
      return `${prefix}${flag}${sep}${q}${' '.repeat(innerLen)}${q}`;
    },
  );
}

function mergeHighlightSpans(spans: readonly ApprovalCommandHighlightSpan[]): ApprovalCommandHighlightSpan[] {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ApprovalCommandHighlightSpan[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1]!;
    const cur = sorted[i]!;
    if (cur.start <= prev.end) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, cur.end),
      };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Computes exact UTF-16 `[start, end)` highlight spans inside the original `command`
 * by scanning individual parsed shell segments (never matching across `&&`/`;`/`|`,
 * comments, data heredocs, or quoted prose flags such as `-m "..."`).
 */
export function computeApprovalCommandHighlightSpans(
  command: string,
  options?: {
    readonly rulePattern?: string;
    readonly kind?:
      | 'command_guard'
      | 'headless_git'
      | 'git_push_release'
      | 'dangerous_command'
      | 'security_guard'
      | 'immune_guard';
  },
): ApprovalCommandHighlightSpan[] {
  if (command.length === 0) {
    return [];
  }

  const segmentSpans = locateHighlightableSegmentSpans(command);
  if (segmentSpans.length === 0) {
    return [];
  }

  const rawRulePattern = options?.rulePattern?.trim();
  const patterns: Array<RegExp | string> = [];

  if (rawRulePattern && rawRulePattern.length > 0) {
    try {
      patterns.push(new RegExp(rawRulePattern, 'giu'));
    } catch {
      try {
        patterns.push(new RegExp(rawRulePattern, 'gi'));
      } catch {
        patterns.push(rawRulePattern);
      }
    }
  } else {
    const kind = options?.kind ?? 'command_guard';
    patterns.push(...HIGHLIGHT_DEFAULT_PATTERNS[kind]);
  }

  const rawMatches: ApprovalCommandHighlightSpan[] = [];

  for (const seg of segmentSpans) {
    const origSeg = command.slice(seg.start, seg.end);
    const maskedSeg = maskProseFlagValuesPreservingLength(origSeg);

    for (const pattern of patterns) {
      if (typeof pattern === 'string') {
        const lowerMask = maskedSeg.toLowerCase();
        const lowerPat = pattern.toLowerCase();
        let searchFrom = 0;
        while (searchFrom < lowerMask.length) {
          const idx = lowerMask.indexOf(lowerPat, searchFrom);
          if (idx < 0) break;
          const endIdx = idx + pattern.length;
          if (maskedSeg.slice(idx, endIdx).trim().length > 0) {
            rawMatches.push({ start: seg.start + idx, end: seg.start + endIdx });
          }
          searchFrom = Math.max(endIdx, idx + 1);
        }
      } else {
        pattern.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = pattern.exec(maskedSeg)) !== null) {
          if (m[0].length === 0) {
            pattern.lastIndex += 1;
            continue;
          }
          const matchedText = maskedSeg.slice(m.index, m.index + m[0].length);
          if (matchedText.trim().length > 0) {
            const leadTrim = matchedText.length - matchedText.trimStart().length;
            const trailTrim = matchedText.length - matchedText.trimEnd().length;
            const start = seg.start + m.index + leadTrim;
            const end = seg.start + m.index + m[0].length - trailTrim;
            if (end > start) {
              rawMatches.push({ start, end });
            }
          }
        }
      }
    }
  }

  return mergeHighlightSpans(rawMatches);
}
