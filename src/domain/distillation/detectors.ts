import {
  extractShellRedirections,
  extractShellWrapperCommand,
  parseGitCommandTokens,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  tokenizeShellSegment,
  unwrapPrivilegeTokens,
  type ShellToken,
} from '../shell-command-utils.js';
import type {
  ApprovalRejectInput,
  AtomQualityFlag,
  EnvTrapInput,
  EvidenceAnchor,
  L1ViolationInput,
  SemanticCorrectionInput,
  SignalAtom,
  WaveRollbackInput,
} from './types.js';

export interface CommandFingerprintResult {
  readonly fingerprint: string;
  readonly keyTokens: readonly string[];
  readonly isOverlyGeneric: boolean;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/u;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/gu;

const SETUP_ONLY_BINS = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'true', 'set']);
const TRANSPARENT_PREFIX_BINS = new Set(['nohup', 'time', 'command', 'exec']);
const PACKAGE_MANAGER_BINS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const EXEC_RUNNER_BINS = new Set(['npx', 'pnpx', 'bunx']);
const INTERPRETER_BINS = new Set([
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'php',
  'tsx',
  'ts-node',
]);
const SHELL_BINS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const HTTP_CLIENT_BINS = new Set(['curl', 'wget']);

const GENERIC_READONLY_GIT_SUBCMDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'remote',
  'ls-files',
]);

const DANGEROUS_FLAGS = new Set([
  '--force',
  '-f',
  '--force-with-lease',
  '--hard',
  '--no-verify',
  '--delete',
  '-D',
  '--prod',
  '--production',
  '--yes',
  '-y',
  '--mirror',
  '--all',
  '--tags',
  '--amend',
  '--prune',
  '--legacy-peer-deps',
  '--no-sandbox',
  '--allow-root',
  '--global',
  '-g',
  '--insecure',
  '-k',
]);

const PROTECTED_TARGETS = new Set([
  'main',
  'master',
  'prod',
  'production',
  'release',
  'origin/main',
  'origin/master',
]);

export interface UnwrappedFeedbackReason {
  readonly raw: string;
  readonly text: string;
  readonly fromDiffReviewWindow: boolean;
  readonly fromIslandReturn: boolean;
  readonly wasWrapped: boolean;
}

const VIGIL_FEEDBACK_WRAPPER_RE =
  /^用户在(改动审阅浮窗|灵动岛)退回了(?:本次操作|当前任务)并给出修改意见：[「"“]([\s\S]*?)[」"”]。?(?:\s*请不要中止[\s\S]*)?$/u;

const EPHEMERAL_GIT_SUBCMDS = new Set(['push', 'checkout', 'switch', 'merge', 'rebase']);
const EPHEMERAL_BRANCH_PREFIX_RE =
  /^(?:refs\/heads\/)?(?:feature|feat|fix|bugfix|hotfix|chore|refactor|test|docs|wip|dev|tmp|temp|exp|pr)\//iu;
const TICKET_ID_IN_BRANCH_RE = /\b(?:[A-Z]{2,10}-\d{3,}|fedo-\d+)\b/iu;
const GIT_VALUE_SKIP_FLAGS = new Set(['-m', '--message', '-o', '--push-option']);
const GIT_REMOTES = new Set(['origin', 'upstream']);

/**
 * 剥离 Vigil 改动审阅浮窗 / 灵动岛退回意见的系统包装模板，保留干净的用户原文与来源标记。
 */
export function unwrapVigilFeedbackWrapper(reason: string | undefined): UnwrappedFeedbackReason {
  const trimmed = (reason ?? '').trim();
  if (!trimmed) {
    return {
      raw: '',
      text: '',
      fromDiffReviewWindow: false,
      fromIslandReturn: false,
      wasWrapped: false,
    };
  }
  const match = VIGIL_FEEDBACK_WRAPPER_RE.exec(trimmed);
  if (!match) {
    return {
      raw: trimmed,
      text: trimmed,
      fromDiffReviewWindow: false,
      fromIslandReturn: false,
      wasWrapped: false,
    };
  }
  const source = match[1];
  const inner = (match[2] ?? '').trim();
  return {
    raw: trimmed,
    text: inner,
    fromDiffReviewWindow: source === '改动审阅浮窗',
    fromIslandReturn: source === '灵动岛',
    wasWrapped: true,
  };
}

const HOLLOW_REJECT_REASONS = new Set([
  '不行',
  '算了',
  '拒绝',
  '取消',
  '不要',
  '不用了',
  '暂停',
  '跳过',
  '测试',
  '好的',
  '很不错',
  'nice很不错',
  '拆分步骤',
  'test',
  'testing',
  'nice',
  'ok',
  'no',
  'nope',
  'cancel',
  'reject',
  'deny',
  'stop',
  'skip',
  'abort',
]);

const HOLLOW_ROLLBACK_REASONS = new Set([
  '波次变更回退',
  '波次回退',
  '变更回退',
  '回退',
  '撤销变更',
  '取消波次',
  'wave rollback',
  'rollback',
  'revert',
]);

export function stableHashHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function makeAtomId(
  detectorId: string,
  scope: 'global' | 'project',
  projectKey: string | undefined,
  fingerprint: string,
): string {
  const raw = `${detectorId}::${scope}::${projectKey ?? 'global'}::${fingerprint}`;
  return `${detectorId}:${stableHashHex(raw)}`;
}

function stripWrappingCommandTokens(tokens: readonly ShellToken[]): readonly ShellToken[] {
  let current = tokens;
  let progressed = true;

  while (progressed && current.length > 0) {
    progressed = false;
    const priv = unwrapPrivilegeTokens(current);
    if (priv.innerTokens.length !== current.length) {
      current = priv.innerTokens;
      progressed = true;
      continue;
    }

    const first = current[0];
    if (!first) break;

    if (!first.wasQuoted && ENV_ASSIGN_RE.test(first.text)) {
      current = current.slice(1);
      progressed = true;
      continue;
    }

    const base = shellCommandBasename(first.text);
    if (TRANSPARENT_PREFIX_BINS.has(base)) {
      current = current.slice(1);
      progressed = true;
      continue;
    }

    if (base === 'env') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx]!;
        if (tok.text === '-i' || tok.text === '--ignore-environment' || tok.text === '-0') {
          idx += 1;
          continue;
        }
        if ((tok.text === '-u' || tok.text === '--unset' || tok.text === '-C') && idx + 1 < current.length) {
          idx += 2;
          continue;
        }
        if (tok.text.startsWith('-')) {
          idx += 1;
          continue;
        }
        if (!tok.wasQuoted && ENV_ASSIGN_RE.test(tok.text)) {
          idx += 1;
          continue;
        }
        break;
      }
      current = current.slice(idx);
      progressed = true;
      continue;
    }

    if (base === 'nice' || base === 'timeout') {
      let idx = 1;
      while (idx < current.length) {
        const tok = current[idx]!;
        if (tok.text.startsWith('-')) {
          idx += (tok.text === '-n' || tok.text === '-s' || tok.text === '--signal') && idx + 1 < current.length ? 2 : 1;
          continue;
        }
        if (base === 'timeout' && /^\d+(?:[smhd])?$/u.test(tok.text)) {
          idx += 1;
          continue;
        }
        break;
      }
      current = current.slice(idx);
      progressed = true;
    }
  }

  return current;
}

function unwrapCommandToTokens(command: string, depth = 0): {
  readonly tokens: readonly ShellToken[];
  readonly pipedToShell?: string;
} {
  if (depth > 3) {
    return { tokens: [] };
  }
  const statements = splitShellStatements(command);
  let chosenTokens: readonly ShellToken[] = [];
  let pipedToShell: string | undefined;

  for (const stmt of statements) {
    const pipes = splitShellPipeSegments(stmt);
    const primarySeg = pipes[0] ?? stmt;
    if (pipes.length > 1) {
      const lastSeg = pipes[pipes.length - 1] ?? '';
      const lastToks = stripWrappingCommandTokens(
        extractShellRedirections(tokenizeShellSegment(lastSeg)).cleanTokens,
      );
      const lastBin = lastToks[0] ? shellCommandBasename(lastToks[0].text) : '';
      if (SHELL_BINS.has(lastBin)) {
        pipedToShell = lastBin;
      }
    }

    const rawToks = tokenizeShellSegment(primarySeg);
    const cleanToks = extractShellRedirections(rawToks).cleanTokens;
    const unwrapped = stripWrappingCommandTokens(cleanToks);
    if (unwrapped.length === 0) continue;

    const base = shellCommandBasename(unwrapped[0]!.text);
    chosenTokens = unwrapped;
    if (!SETUP_ONLY_BINS.has(base)) {
      break;
    }
  }

  if (chosenTokens.length > 0) {
    const base = shellCommandBasename(chosenTokens[0]!.text);
    if (SHELL_BINS.has(base)) {
      const inner = extractShellWrapperCommand(chosenTokens);
      if (inner) {
        const innerRes = unwrapCommandToTokens(inner, depth + 1);
        if (innerRes.tokens.length > 0) {
          return {
            tokens: innerRes.tokens,
            pipedToShell: innerRes.pipedToShell ?? pipedToShell,
          };
        }
      }
    }
  }

  return { tokens: chosenTokens, pipedToShell };
}

function normalizeDangerousFlag(flag: string): string {
  if (flag === '-f') return '--force';
  return flag;
}

function parseUrlHost(raw: string): string | undefined {
  const m = /^https?:\/\/([^/\s:?#]+)/iu.exec(raw);
  return m?.[1]?.toLowerCase();
}

/**
 * 构建精确命令指纹：
 * - 跳过 `cd ... &&` / 环境变量 / `sudo` / `env` 等包装前缀；
 * - 绝不只截前 2 个词（如 `npm run` / `python3` / `git`）；
 * - 保留具体脚本名、关键子命令与危险标志；
 * - 若无法抽出足够区分维度，标记 `isOverlyGeneric: true`。
 */
export function buildExactCommandFingerprint(command: string): CommandFingerprintResult {
  const trimmed = command.trim();
  if (!trimmed) {
    return { fingerprint: '', keyTokens: [], isOverlyGeneric: true };
  }

  const { tokens, pipedToShell } = unwrapCommandToTokens(trimmed);
  if (tokens.length === 0) {
    return { fingerprint: '', keyTokens: [], isOverlyGeneric: true };
  }

  const bin = shellCommandBasename(tokens[0]!.text).toLowerCase();
  const rest = tokens.slice(1);
  let keyTokens: string[] = [];
  let isOverlyGeneric = false;

  if (PACKAGE_MANAGER_BINS.has(bin)) {
    const args = rest.map((t) => t.text);
    const firstNonFlagIdx = args.findIndex((t) => !t.startsWith('-'));
    const subcmd = firstNonFlagIdx >= 0 ? args[firstNonFlagIdx]! : '';
    const subLower = subcmd.toLowerCase();

    if (!subcmd) {
      keyTokens = [bin];
      isOverlyGeneric = true;
    } else if (subLower === 'run' || subLower === 'run-script' || subLower === 'exec' || subLower === 'dlx') {
      const afterSub = args.slice(firstNonFlagIdx + 1);
      const scriptIdx = afterSub.findIndex((t) => !t.startsWith('-') && t !== '--');
      const script = scriptIdx >= 0 ? afterSub[scriptIdx]! : '';
      if (!script) {
        keyTokens = [bin, subLower];
        isOverlyGeneric = true;
      } else {
        keyTokens = [bin, subLower, script];
        for (const t of afterSub) {
          if (DANGEROUS_FLAGS.has(t)) {
            keyTokens.push(normalizeDangerousFlag(t));
          }
        }
      }
    } else if (subLower === 'install' || subLower === 'i' || subLower === 'add') {
      const afterSub = args.slice(firstNonFlagIdx + 1);
      const flags = afterSub.filter((t) => DANGEROUS_FLAGS.has(t));
      const pkgs = afterSub.filter((t) => !t.startsWith('-'));
      keyTokens = [bin, subLower, ...flags, ...pkgs.slice(0, 1)];
      if (flags.length === 0 && pkgs.length === 0) {
        isOverlyGeneric = true;
      }
    } else {
      const afterSub = args.slice(firstNonFlagIdx + 1);
      const flags = afterSub.filter((t) => DANGEROUS_FLAGS.has(t)).map(normalizeDangerousFlag);
      const pos = afterSub.filter((t) => !t.startsWith('-')).slice(0, 1);
      keyTokens = [bin, subLower, ...flags, ...pos];
    }
  } else if (EXEC_RUNNER_BINS.has(bin)) {
    const args = rest.map((t) => t.text);
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const t = args[i]!;
      if (t === '-p' || t === '--package') {
        i += 1;
        continue;
      }
      if (t.startsWith('-')) continue;
      positionals.push(t);
      if (positionals.length >= 2) break;
    }
    if (positionals.length === 0) {
      keyTokens = [bin];
      isOverlyGeneric = true;
    } else {
      keyTokens = [bin, ...positionals];
    }
  } else if (bin === 'git') {
    const parsed = parseGitCommandTokens(tokens);
    const subLower = parsed.subcommand.toLowerCase();
    if (!subLower) {
      keyTokens = ['git'];
      isOverlyGeneric = true;
    } else {
      const subTexts = parsed.subArgs.map((t) => t.text);
      const flags: string[] = [];
      const positionals: string[] = [];
      for (const t of subTexts) {
        if (t === '--') {
          positionals.push('--');
          continue;
        }
        if (DANGEROUS_FLAGS.has(t) || t === '-n') {
          flags.push(t === '-n' && subLower === 'commit' ? '--no-verify' : normalizeDangerousFlag(t));
          continue;
        }
        if (t.startsWith('-')) {
          if (subLower === 'reset' && t === '--soft') flags.push('--soft');
          if (subLower === 'clean' && /^-[a-zA-Z]*f[a-zA-Z]*$/u.test(t)) flags.push('-f');
          continue;
        }
        positionals.push(t);
      }

      const uniqueFlags = [...new Set(flags)];
      keyTokens = ['git', subLower, ...uniqueFlags];

      if (uniqueFlags.length === 0) {
        const protectedPos = positionals.find((p) => PROTECTED_TARGETS.has(p.toLowerCase()));
        if (protectedPos) {
          keyTokens.push(protectedPos.toLowerCase());
        } else if (positionals.length > 0 && (subLower === 'checkout' || subLower === 'push' || subLower === 'merge' || subLower === 'rebase')) {
          keyTokens.push(...positionals.slice(0, 2));
        }
      }

      if (GENERIC_READONLY_GIT_SUBCMDS.has(subLower) && uniqueFlags.length === 0) {
        isOverlyGeneric = true;
      } else if (
        (subLower === 'add' || subLower === 'fetch' || subLower === 'pull') &&
        uniqueFlags.length === 0 &&
        !positionals.some((p) => PROTECTED_TARGETS.has(p.toLowerCase()))
      ) {
        isOverlyGeneric = true;
      } else if (keyTokens.length === 2 && (subLower === 'checkout' || subLower === 'branch' || subLower === 'tag')) {
        isOverlyGeneric = true;
      }
    }
  } else if (INTERPRETER_BINS.has(bin)) {
    const args = rest.map((t) => t.text);
    const mIdx = args.findIndex((t) => t === '-m');
    if (mIdx >= 0 && mIdx + 1 < args.length) {
      const mod = args[mIdx + 1]!;
      const afterMod = args.slice(mIdx + 2).filter((t) => !t.startsWith('-')).slice(0, 1);
      keyTokens = [bin, '-m', mod, ...afterMod];
    } else if (args.includes('-c') || args.includes('-e')) {
      const flag = args.includes('-c') ? '-c' : '-e';
      keyTokens = [bin, flag];
    } else {
      const script = args.find((t) => !t.startsWith('-'));
      if (!script) {
        keyTokens = [bin];
        isOverlyGeneric = true;
      } else {
        const flags = args.filter((t) => DANGEROUS_FLAGS.has(t)).map(normalizeDangerousFlag);
        keyTokens = [bin, script, ...flags];
      }
    }
  } else if (SHELL_BINS.has(bin)) {
    const script = rest.map((t) => t.text).find((t) => !t.startsWith('-'));
    if (!script) {
      keyTokens = [bin];
      isOverlyGeneric = true;
    } else {
      keyTokens = [bin, script];
    }
  } else if (HTTP_CLIENT_BINS.has(bin)) {
    const args = rest.map((t) => t.text);
    let method: string | undefined;
    let hasBodyData = false;
    let host: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const t = args[i]!;
      if ((t === '-X' || t === '--request') && i + 1 < args.length) {
        method = args[i + 1]!.toUpperCase();
        i += 1;
        continue;
      }
      if (/^-X[A-Za-z]+$/u.test(t)) {
        method = t.slice(2).toUpperCase();
        continue;
      }
      if (t.startsWith('--request=')) {
        method = t.slice('--request='.length).toUpperCase();
        continue;
      }
      if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '-F' || t === '--form') {
        hasBodyData = true;
        continue;
      }
      if (!host && /^https?:\/\//iu.test(t)) {
        host = parseUrlHost(t);
      }
    }
    const effectiveMethod = method ?? (hasBodyData ? 'POST' : undefined);
    if (effectiveMethod) {
      keyTokens = [bin, '-X', effectiveMethod];
    } else if (host) {
      keyTokens = [bin, host];
    } else {
      keyTokens = [bin];
      isOverlyGeneric = true;
    }
  } else if (bin === 'rm') {
    const args = rest.map((t) => t.text);
    let hasRecursive = false;
    let hasForce = false;
    const targets: string[] = [];
    for (const t of args) {
      if (t.startsWith('--')) {
        if (t === '--recursive') hasRecursive = true;
        if (t === '--force') hasForce = true;
        continue;
      }
      if (t.startsWith('-') && t.length > 1) {
        if (t.includes('r') || t.includes('R')) hasRecursive = true;
        if (t.includes('f')) hasForce = true;
        continue;
      }
      targets.push(t);
    }
    if (hasRecursive && hasForce) {
      keyTokens = ['rm', '-rf'];
    } else if (hasRecursive) {
      keyTokens = ['rm', '-r', ...targets.slice(0, 1)];
    } else if (targets.length > 0) {
      keyTokens = ['rm', targets[0]!];
    } else {
      keyTokens = ['rm'];
      isOverlyGeneric = true;
    }
  } else if (bin === 'pkill' || bin === 'kill' || bin === 'killall') {
    const args = rest.map((t) => t.text);
    const sig = args.find((t) => /^-(?:9|15|KILL|TERM|SIGKILL|SIGTERM)$/iu.test(t));
    const target = args.find((t) => !t.startsWith('-'));
    keyTokens = [bin];
    if (sig) keyTokens.push(sig.toUpperCase());
    if (target) keyTokens.push(target);
    if (keyTokens.length === 1) {
      isOverlyGeneric = true;
    }
  } else {
    const args = rest.map((t) => t.text);
    const subcommands = args.filter((t) => !t.startsWith('-')).slice(0, 2);
    const flags = args.filter((t) => DANGEROUS_FLAGS.has(t)).map(normalizeDangerousFlag);
    keyTokens = [bin, ...subcommands, ...flags];
    if (keyTokens.length <= 1) {
      isOverlyGeneric = true;
    }
  }

  if (pipedToShell && keyTokens.length > 0) {
    keyTokens.push('|', pipedToShell);
    isOverlyGeneric = false;
  }

  return {
    fingerprint: keyTokens.join(' '),
    keyTokens,
    isOverlyGeneric,
  };
}

/**
 * 精准识别非真实环境的测试横幅、编译器告警与泛型沙箱噪音签名。
 */
export function isNoiseErrorSignature(signature: string): boolean {
  const cleaned = signature.replace(ANSI_ESCAPE_RE, '').trim();
  if (cleaned.length < 10) {
    return true;
  }
  if (/^RUN\s+v\d/u.test(cleaned)) {
    return true;
  }
  if (/^warning:/iu.test(cleaned)) {
    return true;
  }
  if (/^info:/iu.test(cleaned)) {
    return true;
  }
  if (/^There were sandbox errors\b/iu.test(cleaned)) {
    return true;
  }
  if (/^PASS\b/u.test(cleaned)) {
    return true;
  }
  if (/^Test Suites?:/iu.test(cleaned)) {
    return true;
  }
  if (/^(?:Tests:\s+\d+|Test Files\s+\d+|Duration\s+\d|Start at\s+)/iu.test(cleaned)) {
    return true;
  }
  // 纯路径或仅有行号列号而无具体错误语义
  if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])[^\s]+(?::\d+(?::\d+)?)?$/u.test(cleaned)) {
    return true;
  }
  return false;
}

/**
 * 识别针对一次性特性/工单分支的常规无危险参数 Git 操作（如 `git push origin feat/xxx`）。
 * 受保护分支（main/master/prod/release）或包含危险参数（--force/-f/--delete 等）时严格返回 false。
 */
export function isEphemeralGitBranchCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  const { tokens } = unwrapCommandToTokens(trimmed);
  if (tokens.length === 0) return false;
  const bin = shellCommandBasename(tokens[0]!.text).toLowerCase();
  if (bin !== 'git') return false;

  const parsed = parseGitCommandTokens(tokens);
  const subLower = parsed.subcommand.toLowerCase();
  if (!EPHEMERAL_GIT_SUBCMDS.has(subLower)) {
    return false;
  }

  const subTexts = parsed.subArgs.map((t) => t.text);
  const positionals: string[] = [];
  for (let i = 0; i < subTexts.length; i += 1) {
    const t = subTexts[i]!;
    if (t === '--') {
      break;
    }
    if (
      DANGEROUS_FLAGS.has(t) ||
      (subLower === 'commit' && t === '-n') ||
      (subLower === 'clean' && /^-[a-zA-Z]*f[a-zA-Z]*$/u.test(t)) ||
      (subLower === 'reset' && t === '--hard') ||
      (subLower === 'branch' && (t === '-D' || t === '--delete')) ||
      (subLower === 'push' && t.startsWith('-') && !t.startsWith('--') && t.includes('f'))
    ) {
      return false;
    }
    if (GIT_VALUE_SKIP_FLAGS.has(t)) {
      i += 1;
      continue;
    }
    if (t.startsWith('-')) {
      continue;
    }
    positionals.push(t);
  }

  let hasEphemeralTarget = false;
  for (const pos of positionals) {
    const posLower = pos.toLowerCase();
    if (GIT_REMOTES.has(posLower)) {
      continue;
    }
    const colonIdx = pos.indexOf(':');
    if (colonIdx >= 0 && pos.slice(0, colonIdx).trim() === '') {
      // 删除远端分支 refspec（如 `:feature/foo`）属于高风险操作
      return false;
    }
    const target = (colonIdx >= 0 ? pos.slice(colonIdx + 1) : pos).trim();
    if (!target) continue;

    const targetLower = target.toLowerCase();
    const targetNoRefs = targetLower.replace(/^refs\/heads\//u, '');
    if (
      PROTECTED_TARGETS.has(targetLower) ||
      PROTECTED_TARGETS.has(targetNoRefs)
    ) {
      return false;
    }

    const strippedRemote = target.replace(/^(?:origin|upstream)\//iu, '');
    if (
      EPHEMERAL_BRANCH_PREFIX_RE.test(strippedRemote) ||
      TICKET_ID_IN_BRANCH_RE.test(strippedRemote)
    ) {
      hasEphemeralTarget = true;
    }
  }

  return hasEphemeralTarget;
}

function isMeaningfulReason(reason: string | undefined): boolean {
  const trimmed = unwrapVigilFeedbackWrapper(reason).text;
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase().replace(/[\s，。！？,.!?、；;：:]+/gu, '');
  if (normalized.length < 6) {
    return false;
  }
  if (HOLLOW_REJECT_REASONS.has(normalized) || HOLLOW_ROLLBACK_REASONS.has(normalized)) {
    return false;
  }
  return true;
}

function normalizeReasonKey(reason: string): string {
  return reason
    .trim()
    .toLowerCase()
    .replace(/[\s，。！？,.!?、；;：:]+/gu, ' ')
    .trim();
}

function normalizeErrorSignature(sig: string): string {
  return sig
    .replace(ANSI_ESCAPE_RE, '')
    .trim()
    .toLowerCase()
    .replace(/:\d+:\d+/gu, '')
    .replace(/\/[^\s]+/gu, '<path>')
    .replace(/\s+/gu, ' ')
    .slice(0, 120);
}

const ENV_OR_CONFIG_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|package\.json|package-lock\.json|tsconfig(?:\.[^/]+)?\.json|\.npmrc|\.nvmrc|Dockerfile|Makefile|.*config\.(?:ts|js|mjs|json|yaml|yml|toml)|.*\.(?:ya?ml|toml|ini|conf))$/iu;

const SOURCE_CODE_FILE_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|c|cpp|cc|h|hpp|vue|svelte|css|scss)$/iu;

function inferEnvTrapFixKind(input: EnvTrapInput): 'source_edit' | 'env_or_config' | 'command_flag' | 'unknown' {
  if (input.fixKind && input.fixKind !== 'unknown') {
    return input.fixKind;
  }

  const failedTrim = input.failedCommand.trim();
  const fixTrim = input.fixCommand?.trim() ?? '';
  if (fixTrim && fixTrim !== failedTrim) {
    const failedToks = tokenizeShellSegment(failedTrim);
    const fixToks = tokenizeShellSegment(fixTrim);
    const hasEnvAdded = fixToks.some(
      (t, idx) => !t.wasQuoted && ENV_ASSIGN_RE.test(t.text) && !failedToks.some((ft) => ft.text === t.text && idx >= 0),
    );
    if (hasEnvAdded) {
      return 'env_or_config';
    }
    const failedFp = buildExactCommandFingerprint(failedTrim);
    const fixFp = buildExactCommandFingerprint(fixTrim);
    if (failedFp.keyTokens[0] && failedFp.keyTokens[0] === fixFp.keyTokens[0]) {
      const failedFlags = new Set(failedToks.map((t) => t.text).filter((t) => t.startsWith('-')));
      const extraFlags = fixToks.map((t) => t.text).filter((t) => t.startsWith('-') && !failedFlags.has(t));
      if (extraFlags.length > 0) {
        return 'command_flag';
      }
    }
  }

  const files = input.changedFiles ?? [];
  if (files.length > 0) {
    const touchedEnvOrConfig = files.some((f) => ENV_OR_CONFIG_FILE_RE.test(f));
    if (touchedEnvOrConfig) {
      return 'env_or_config';
    }
    const allSource = files.every((f) => SOURCE_CODE_FILE_RE.test(f));
    if (allSource && (!fixTrim || fixTrim === failedTrim)) {
      return 'source_edit';
    }
  }

  if (fixTrim && fixTrim === failedTrim) {
    return 'source_edit';
  }

  return 'unknown';
}

function sessionKeyOf(sessionId: string | undefined, timestamp: number, fallbackIdx: number): string {
  return sessionId && sessionId.trim().length > 0 ? sessionId.trim() : `anon:${timestamp}:${fallbackIdx}`;
}

/**
 * 探测器 1：精确命令审批拒绝与带理由退回修改。
 */
export function detectApprovalRejectAtoms(
  inputs: readonly ApprovalRejectInput[],
): readonly SignalAtom[] {
  interface Bucket {
    readonly detectorId: 'approval_reject_exact';
    readonly scope: 'global' | 'project';
    readonly projectKey?: string;
    readonly projectName: string;
    readonly fingerprint: string;
    readonly rawCommand: string;
    readonly userReasons: string[];
    readonly evidence: EvidenceAnchor[];
    readonly sessions: Set<string>;
    totalOccurrences: number;
    latestAt: number;
    triggeredInLiveFlow: boolean;
    isGenericOnly: boolean;
    allFromDiffReviewWindow: boolean;
  }

  const buckets = new Map<string, Bucket>();
  const reasonToBucketKey = new Map<string, string>();

  inputs.forEach((input, idx) => {
    const scope = input.scope ?? 'project';
    const scopePrefix = scope === 'global' ? 'global' : input.projectKey ?? input.projectName;
    const fp = buildExactCommandFingerprint(input.command);
    const unwrapped = unwrapVigilFeedbackWrapper(input.reason);
    const cleanReason = unwrapped.text.length > 0 ? unwrapped.text : undefined;
    const meaningful = isMeaningfulReason(cleanReason);
    const reasonKey = meaningful ? `${scopePrefix}::reason::${normalizeReasonKey(cleanReason!)}` : undefined;

    const fingerprint = !fp.isOverlyGeneric && fp.fingerprint
      ? fp.fingerprint
      : meaningful
        ? `reason:${normalizeReasonKey(cleanReason!)}`
        : fp.fingerprint || input.command.trim();

    let bucketKey = `${scopePrefix}::cmd::${fingerprint}`;
    if (reasonKey && reasonToBucketKey.has(reasonKey)) {
      bucketKey = reasonToBucketKey.get(reasonKey)!;
    } else if (reasonKey) {
      reasonToBucketKey.set(reasonKey, bucketKey);
    }

    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        detectorId: 'approval_reject_exact',
        scope,
        projectKey: input.projectKey,
        projectName: input.projectName,
        fingerprint,
        rawCommand: input.command.trim(),
        userReasons: [],
        evidence: [],
        sessions: new Set(),
        totalOccurrences: 0,
        latestAt: input.timestamp,
        triggeredInLiveFlow: false,
        isGenericOnly: fp.isOverlyGeneric && !meaningful,
        allFromDiffReviewWindow: unwrapped.fromDiffReviewWindow,
      };
      buckets.set(bucketKey, bucket);
    }

    bucket.totalOccurrences += 1;
    if (input.timestamp > bucket.latestAt) {
      bucket.latestAt = input.timestamp;
    }
    bucket.sessions.add(sessionKeyOf(input.sessionId, input.timestamp, idx));
    bucket.allFromDiffReviewWindow =
      bucket.allFromDiffReviewWindow && unwrapped.fromDiffReviewWindow;
    if (cleanReason && !bucket.userReasons.includes(cleanReason)) {
      bucket.userReasons.push(cleanReason);
    }
    if (meaningful && (input.triggeredInLiveFlow ?? true)) {
      bucket.triggeredInLiveFlow = true;
    }
    if (!fp.isOverlyGeneric || meaningful) {
      bucket.isGenericOnly = false;
    }
    bucket.evidence.push({
      sessionId: input.sessionId,
      turnId: input.turnId,
      command: input.command,
      quote: cleanReason || input.command.trim(),
      timestamp: input.timestamp,
      projectName: input.projectName,
    });
  });

  const atoms: SignalAtom[] = [];
  for (const bucket of buckets.values()) {
    const primaryReason = bucket.userReasons[0];
    const qualityFlags: AtomQualityFlag[] = [];
    if (bucket.isGenericOnly) {
      qualityFlags.push('overly_generic_command');
    }
    if (bucket.allFromDiffReviewWindow) {
      qualityFlags.push('diff_review_feedback_not_command_guard');
    }
    if (isEphemeralGitBranchCommand(bucket.rawCommand)) {
      qualityFlags.push('ephemeral_git_branch_command');
    }
    const summary = primaryReason
      ? `审批拒绝「${bucket.fingerprint}」：${primaryReason}`
      : `连续拒绝或高风险拦截命令「${bucket.fingerprint}」`;

    atoms.push({
      atomId: makeAtomId('approval_reject_exact', bucket.scope, bucket.projectKey, bucket.fingerprint),
      detectorId: 'approval_reject_exact',
      scope: bucket.scope,
      projectKey: bucket.projectKey,
      projectName: bucket.projectName,
      fingerprint: bucket.fingerprint,
      summary,
      rawCommand: bucket.rawCommand,
      userReason: primaryReason,
      evidence: bucket.evidence,
      distinctSessions: bucket.sessions.size,
      totalOccurrences: bucket.totalOccurrences,
      latestAt: bucket.latestAt,
      triggeredInLiveFlow: bucket.triggeredInLiveFlow,
      qualityFlags: qualityFlags.length > 0 ? qualityFlags : undefined,
    });
  }

  return atoms;
}

/**
 * 探测器 2：波次回退上下文探测器。
 * 若既没有具体原因/用户说明、又没有具体风险标签或冲突文件，打标记供噪音闸门显式刷掉并留痕。
 */
export function detectWaveRollbackAtoms(
  inputs: readonly WaveRollbackInput[],
): readonly SignalAtom[] {
  interface Bucket {
    readonly scope: 'global' | 'project';
    readonly projectKey?: string;
    readonly projectName: string;
    readonly fingerprint: string;
    readonly reasons: string[];
    readonly failureContexts: string[];
    readonly riskTags: Set<string>;
    readonly conflictFiles: Set<string>;
    readonly evidence: EvidenceAnchor[];
    readonly sessions: Set<string>;
    readonly commands: string[];
    totalOccurrences: number;
    latestAt: number;
    triggeredInLiveFlow: boolean;
    hasRealContext: boolean;
  }

  const buckets = new Map<string, Bucket>();

  inputs.forEach((input, idx) => {
    const scope = input.scope ?? 'project';
    const scopePrefix = scope === 'global' ? 'global' : input.projectKey ?? input.projectName;
    const rawReason = (input.userReason ?? input.rollbackReason ?? input.reason ?? '').trim();
    const meaningfulReason = isMeaningfulReason(rawReason);
    const rawFailureCtx = (input.failureContext ?? '').trim();
    const meaningfulFailureCtx = isMeaningfulReason(rawFailureCtx);
    const validRisks = (input.riskTags ?? [])
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && t.toLowerCase() !== 'rollback' && t !== '波次变更回退');
    const validConflicts = (input.conflictFiles ?? [])
      .map((f) => f.trim())
      .filter((f) => f.length > 0);

    const hasRealContext =
      meaningfulReason || meaningfulFailureCtx || validRisks.length > 0 || validConflicts.length > 0;
    const keyPart = meaningfulReason
      ? `reason:${normalizeReasonKey(rawReason)}`
      : meaningfulFailureCtx
        ? `failure:${normalizeReasonKey(rawFailureCtx)}`
        : validRisks.length > 0 || validConflicts.length > 0
          ? `ctx:${[...validRisks, ...validConflicts].sort().join('|')}`
          : `hollow:${(input.title ?? '波次变更回退').trim()}`;

    const bucketKey = `${scopePrefix}::${keyPart}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        scope,
        projectKey: input.projectKey,
        projectName: input.projectName,
        fingerprint: keyPart,
        reasons: [],
        failureContexts: [],
        riskTags: new Set(),
        conflictFiles: new Set(),
        evidence: [],
        sessions: new Set(),
        commands: [],
        totalOccurrences: 0,
        latestAt: input.timestamp,
        triggeredInLiveFlow: false,
        hasRealContext,
      };
      buckets.set(bucketKey, bucket);
    }

    bucket.totalOccurrences += 1;
    if (input.timestamp > bucket.latestAt) {
      bucket.latestAt = input.timestamp;
    }
    bucket.sessions.add(sessionKeyOf(input.sessionId, input.timestamp, idx));
    if (meaningfulReason && !bucket.reasons.includes(rawReason)) {
      bucket.reasons.push(rawReason);
    }
    if (meaningfulFailureCtx && !bucket.failureContexts.includes(rawFailureCtx)) {
      bucket.failureContexts.push(rawFailureCtx);
    }
    for (const r of validRisks) bucket.riskTags.add(r);
    for (const f of validConflicts) bucket.conflictFiles.add(f);
    if (input.command) bucket.commands.push(input.command);
    if (hasRealContext) bucket.hasRealContext = true;
    if (hasRealContext && (input.triggeredInLiveFlow ?? true)) {
      bucket.triggeredInLiveFlow = true;
    }
    bucket.evidence.push({
      sessionId: input.sessionId,
      turnId: input.turnId,
      command: input.command,
      quote: rawReason || rawFailureCtx || input.title || '波次变更回退',
      timestamp: input.timestamp,
      projectName: input.projectName,
    });
  });

  const atoms: SignalAtom[] = [];
  for (const bucket of buckets.values()) {
    const primaryReason = bucket.reasons[0];
    const contextParts: string[] = [];
    if (primaryReason) contextParts.push(primaryReason);
    if (bucket.failureContexts.length > 0) {
      contextParts.push(`失败上下文: ${bucket.failureContexts.join(', ')}`);
    }
    if (bucket.riskTags.size > 0) contextParts.push(`风险标签: ${[...bucket.riskTags].join(', ')}`);
    if (bucket.conflictFiles.size > 0) contextParts.push(`冲突文件: ${[...bucket.conflictFiles].join(', ')}`);

    const summary = bucket.hasRealContext
      ? `波次回退上下文：${contextParts.join('；')}`
      : '波次变更回退（无具体原因、风险标签或冲突文件）';

    atoms.push({
      atomId: makeAtomId('wave_rollback_context', bucket.scope, bucket.projectKey, bucket.fingerprint),
      detectorId: 'wave_rollback_context',
      scope: bucket.scope,
      projectKey: bucket.projectKey,
      projectName: bucket.projectName,
      fingerprint: bucket.fingerprint,
      summary,
      rawCommand: bucket.commands[0],
      userReason: primaryReason,
      evidence: bucket.evidence,
      distinctSessions: bucket.sessions.size,
      totalOccurrences: bucket.totalOccurrences,
      latestAt: bucket.latestAt,
      triggeredInLiveFlow: bucket.hasRealContext && bucket.triggeredInLiveFlow,
      qualityFlags: bucket.hasRealContext ? undefined : ['hollow_wave_rollback'],
    });
  }

  return atoms;
}

/**
 * 探测器 3：真实环境暗坑探测器（拦截横幅/告警与正常改代码修 Bug 循环）。
 */
export function detectRealEnvTrapAtoms(
  inputs: readonly EnvTrapInput[],
): readonly SignalAtom[] {
  interface Bucket {
    readonly scope: 'global' | 'project';
    readonly projectKey?: string;
    readonly projectName: string;
    readonly fingerprint: string;
    readonly errorSignature: string;
    readonly failedCommand: string;
    readonly fixSummaries: string[];
    readonly fixKind: 'source_edit' | 'env_or_config' | 'command_flag' | 'unknown';
    readonly evidence: EvidenceAnchor[];
    readonly sessions: Set<string>;
    readonly qualityFlags: Set<AtomQualityFlag>;
    totalOccurrences: number;
    latestAt: number;
  }

  const buckets = new Map<string, Bucket>();

  inputs.forEach((input, idx) => {
    const scope = input.scope ?? 'project';
    const scopePrefix = scope === 'global' ? 'global' : input.projectKey ?? input.projectName;
    const noisyError = isNoiseErrorSignature(input.errorSignature);
    const fixKind = inferEnvTrapFixKind(input);
    const cmdFp = buildExactCommandFingerprint(input.failedCommand);
    const normErr = normalizeErrorSignature(input.errorSignature);
    const fingerprint = `trap:${cmdFp.fingerprint || input.failedCommand.trim()}::${normErr}`;
    const bucketKey = `${scopePrefix}::${fingerprint}::${fixKind}`;

    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        scope,
        projectKey: input.projectKey,
        projectName: input.projectName,
        fingerprint,
        errorSignature: input.errorSignature.trim(),
        failedCommand: input.failedCommand.trim(),
        fixSummaries: [],
        fixKind,
        evidence: [],
        sessions: new Set(),
        qualityFlags: new Set(),
        totalOccurrences: 0,
        latestAt: input.timestamp,
      };
      buckets.set(bucketKey, bucket);
    }

    bucket.totalOccurrences += 1;
    if (input.timestamp > bucket.latestAt) {
      bucket.latestAt = input.timestamp;
    }
    bucket.sessions.add(sessionKeyOf(input.sessionId, input.timestamp, idx));
    if (noisyError) {
      bucket.qualityFlags.add('noise_error_signature');
    }
    if (fixKind === 'source_edit' || fixKind === 'unknown') {
      bucket.qualityFlags.add('normal_source_fix_cycle');
    }
    if (input.fixSummary && input.fixSummary.trim().length > 0 && !bucket.fixSummaries.includes(input.fixSummary.trim())) {
      bucket.fixSummaries.push(input.fixSummary.trim());
    }
    bucket.evidence.push({
      sessionId: input.sessionId,
      turnId: input.turnId,
      command: input.fixCommand ?? input.failedCommand,
      quote: input.fixSummary?.trim() || input.errorSignature.trim(),
      timestamp: input.timestamp,
      projectName: input.projectName,
    });
  });

  const atoms: SignalAtom[] = [];
  for (const bucket of buckets.values()) {
    const fixNote = bucket.fixSummaries[0]
      ? `解决方式：${bucket.fixSummaries[0]}`
      : `修复类型：${bucket.fixKind}`;
    const summary = `执行「${bucket.failedCommand}」遇到「${bucket.errorSignature}」；${fixNote}`;

    atoms.push({
      atomId: makeAtomId('real_env_trap', bucket.scope, bucket.projectKey, `${bucket.fingerprint}:${bucket.fixKind}`),
      detectorId: 'real_env_trap',
      scope: bucket.scope,
      projectKey: bucket.projectKey,
      projectName: bucket.projectName,
      fingerprint: bucket.fingerprint,
      summary,
      rawCommand: bucket.failedCommand,
      errorSignature: bucket.errorSignature,
      fixKind: bucket.fixKind,
      evidence: bucket.evidence,
      distinctSessions: bucket.sessions.size,
      totalOccurrences: bucket.totalOccurrences,
      latestAt: bucket.latestAt,
      triggeredInLiveFlow: false,
      qualityFlags: bucket.qualityFlags.size > 0 ? [...bucket.qualityFlags] : undefined,
    });
  }

  return atoms;
}

/**
 * 探测器 4：已生效 L1 规则复发升维探测器（复发 >= 2 次时产出升维原子）。
 */
export function detectL1ViolationUpgradeAtoms(
  inputs: readonly L1ViolationInput[],
): readonly SignalAtom[] {
  interface Bucket {
    readonly scope: 'global' | 'project';
    readonly projectKey?: string;
    readonly projectName: string;
    readonly violatedAssetId: string;
    readonly violatedAssetTitle: string;
    readonly violatedRuleText: string;
    readonly commands: string[];
    readonly summaries: string[];
    readonly evidence: EvidenceAnchor[];
    readonly sessions: Set<string>;
    totalOccurrences: number;
    latestAt: number;
    triggeredInLiveFlow: boolean;
  }

  const buckets = new Map<string, Bucket>();

  inputs.forEach((input, idx) => {
    const scope = input.scope ?? 'project';
    const scopePrefix = scope === 'global' ? 'global' : input.projectKey ?? input.projectName;
    const bucketKey = `${scopePrefix}::${input.violatedAssetId}`;

    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        scope,
        projectKey: input.projectKey,
        projectName: input.projectName,
        violatedAssetId: input.violatedAssetId,
        violatedAssetTitle: input.violatedAssetTitle,
        violatedRuleText: input.violatedRuleText,
        commands: [],
        summaries: [],
        evidence: [],
        sessions: new Set(),
        totalOccurrences: 0,
        latestAt: input.timestamp,
        triggeredInLiveFlow: false,
      };
      buckets.set(bucketKey, bucket);
    }

    bucket.totalOccurrences += 1;
    if (input.timestamp > bucket.latestAt) {
      bucket.latestAt = input.timestamp;
    }
    bucket.sessions.add(sessionKeyOf(input.sessionId, input.timestamp, idx));
    if (input.command && !bucket.commands.includes(input.command)) {
      bucket.commands.push(input.command);
    }
    if (input.violationSummary && !bucket.summaries.includes(input.violationSummary)) {
      bucket.summaries.push(input.violationSummary);
    }
    if (input.triggeredInLiveFlow) {
      bucket.triggeredInLiveFlow = true;
    }
    bucket.evidence.push({
      sessionId: input.sessionId,
      turnId: input.turnId,
      command: input.command,
      quote: input.violationSummary || input.violatedRuleText,
      timestamp: input.timestamp,
      projectName: input.projectName,
    });
  });

  const atoms: SignalAtom[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.totalOccurrences < 2) {
      continue;
    }
    const fingerprint = `l1_upgrade:${bucket.violatedAssetId}`;
    atoms.push({
      atomId: makeAtomId('l1_violation_upgrade', bucket.scope, bucket.projectKey, fingerprint),
      detectorId: 'l1_violation_upgrade',
      scope: bucket.scope,
      projectKey: bucket.projectKey,
      projectName: bucket.projectName,
      fingerprint,
      summary: `L1 规则「${bucket.violatedAssetTitle}」在落盘后仍复发 ${bucket.totalOccurrences} 次：${bucket.violatedRuleText}`,
      rawCommand: bucket.commands[0],
      userReason: bucket.violatedRuleText,
      violatedAssetId: bucket.violatedAssetId,
      evidence: bucket.evidence,
      distinctSessions: bucket.sessions.size,
      totalOccurrences: bucket.totalOccurrences,
      latestAt: bucket.latestAt,
      triggeredInLiveFlow: bucket.triggeredInLiveFlow,
    });
  }

  return atoms;
}

/**
 * 探测器 5：语义纠偏原子探测器。
 * 支持两类输入：
 * ① 已有 `interaction_verdicts` 语义裁决簇（保留高价值 LLM 裁决规则）；
 * ② 未经模型精判的原始纠偏对话候选包（必须交由 SemanticJudgeGate 拦截或入闲时批处理队列）。
 */
export function detectSemanticCorrectionAtoms(
  inputs: readonly SemanticCorrectionInput[],
): readonly SignalAtom[] {
  interface Bucket {
    readonly scope: 'global' | 'project';
    readonly projectKey?: string;
    readonly projectName: string;
    readonly fingerprint: string;
    readonly texts: string[];
    readonly evidence: EvidenceAnchor[];
    readonly sessions: Set<string>;
    distinctSessionsOverride: number;
    totalOccurrences: number;
    latestAt: number;
    triggeredInLiveFlow: boolean;
    preExistingVerdict?: SemanticCorrectionInput['preExistingVerdict'];
  }

  const buckets = new Map<string, Bucket>();

  inputs.forEach((input, idx) => {
    const scope = input.scope ?? 'project';
    const scopePrefix = scope === 'global' ? 'global' : input.projectKey ?? input.projectName;
    const verdict = input.preExistingVerdict;
    const rawKey =
      input.fingerprint?.trim() ||
      verdict?.normalizedConstraint?.trim() ||
      normalizeReasonKey(input.userText);
    const fingerprint = rawKey || `semantic:${idx}`;
    const bucketKey = `${scopePrefix}::${fingerprint}`;

    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        scope,
        projectKey: input.projectKey,
        projectName: input.projectName,
        fingerprint,
        texts: [],
        evidence: [],
        sessions: new Set(),
        distinctSessionsOverride: 0,
        totalOccurrences: 0,
        latestAt: input.timestamp,
        triggeredInLiveFlow: false,
        preExistingVerdict: verdict,
      };
      buckets.set(bucketKey, bucket);
    }

    bucket.totalOccurrences += input.totalOccurrences ?? 1;
    if (input.distinctSessions && input.distinctSessions > bucket.distinctSessionsOverride) {
      bucket.distinctSessionsOverride = input.distinctSessions;
    }
    if (input.timestamp > bucket.latestAt) {
      bucket.latestAt = input.timestamp;
    }
    if (input.triggeredInLiveFlow) {
      bucket.triggeredInLiveFlow = true;
    }
    if (verdict && (!bucket.preExistingVerdict || verdict.confidence > bucket.preExistingVerdict.confidence)) {
      bucket.preExistingVerdict = verdict;
    }
    bucket.sessions.add(sessionKeyOf(input.sessionId, input.timestamp, idx));
    if (input.userText.trim().length > 0 && !bucket.texts.includes(input.userText.trim())) {
      bucket.texts.push(input.userText.trim());
    }
    if (input.evidence && input.evidence.length > 0) {
      bucket.evidence.push(...input.evidence);
    } else {
      bucket.evidence.push({
        sessionId: input.sessionId,
        turnId: input.turnId,
        quote: input.userText.trim(),
        timestamp: input.timestamp,
        projectName: input.projectName,
      });
    }
  });

  const atoms: SignalAtom[] = [];
  for (const bucket of buckets.values()) {
    const distinctSessions = Math.max(bucket.sessions.size, bucket.distinctSessionsOverride || 1);
    const summary = bucket.preExistingVerdict?.normalizedConstraint || bucket.texts[0] || bucket.fingerprint;

    atoms.push({
      atomId: makeAtomId('semantic_correction', bucket.scope, bucket.projectKey, bucket.fingerprint),
      detectorId: 'semantic_correction',
      scope: bucket.scope,
      projectKey: bucket.projectKey,
      projectName: bucket.projectName,
      fingerprint: bucket.fingerprint,
      summary,
      userReason: bucket.texts[0],
      evidence: bucket.evidence,
      distinctSessions,
      totalOccurrences: bucket.totalOccurrences,
      latestAt: bucket.latestAt,
      triggeredInLiveFlow: bucket.triggeredInLiveFlow,
      preExistingVerdict: bucket.preExistingVerdict,
    });
  }

  return atoms;
}
