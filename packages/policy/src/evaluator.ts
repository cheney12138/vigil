// ============================================================================
// Pure 0-Token Policy Evaluators (Command Guards / Code Redlines / Contracts)
// ============================================================================

import { matchAnyGlob, normalizePolicyPath } from './glob.js';
import type {
  AgentPulsePolicy,
  CommandGuardMatch,
  DeliveryContractGap,
  ExecutedVerifyCommand,
  MutatedFileContent,
  PolicyViolation,
} from './types.js';

function compileSafe(pattern: string, flags = 'u'): RegExp | undefined {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}

function basenameOf(filePath: string): string {
  const norm = normalizePolicyPath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('<!--')
  );
}

function clip(text: string, max: number): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

const PURE_TEXT_DATA_BINS: ReadonlySet<string> = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'echo',
  'printf',
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/u;
const PROSE_FLAG_QUOTED_RE =
  /(^|\s)(--?(?:m|message|grep|title|notes|body))(\s+|=)(?:"(?:\\.|[^"\\])*"|'[^']*')/gu;

function scanBalancedSubstitutionEnd(input: string, startAfterOpen: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = startAfterOpen; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '$' && input[i + 1] === '(') {
        depth += 1;
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return input.length;
}

function splitShellSegmentsAndSubstitutions(command: string): {
  readonly segments: readonly string[];
  readonly substitutions: readonly string[];
} {
  const segments: string[] = [];
  const substitutions: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = scanBalancedSubstitutionEnd(command, i + 2);
      const inner = command.slice(i + 2, end).trim();
      if (inner.length > 0) {
        substitutions.push(inner);
      }
      i = end;
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      const inner = command.slice(i + 1, end).trim();
      if (inner.length > 0) {
        substitutions.push(inner);
      }
      i = end;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }

    const next = command[i + 1];
    if (ch === '\n' || ch === ';') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      i += 1;
      segStart = i + 1;
    } else if (ch === '|') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    }
  }

  const tail = command.slice(segStart).trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return { segments, substitutions };
}

function extractLeadingExecutable(segment: string): string {
  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = cleaned.split(/\s+/u);
  for (const raw of tokens) {
    if (raw.length === 0) continue;
    if (ENV_ASSIGNMENT_RE.test(raw)) continue;
    const unquoted = raw.replace(/^['"]|['"]$/gu, '');
    const slash = unquoted.lastIndexOf('/');
    return (slash >= 0 ? unquoted.slice(slash + 1) : unquoted).toLowerCase();
  }
  return '';
}

function maskQuotedLiterals(segment: string): string {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === '\\' && i + 1 < segment.length) {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < segment.length && segment[end] !== "'") {
        end += 1;
      }
      out += "''";
      i = end < segment.length ? end + 1 : segment.length;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      while (end < segment.length) {
        if (segment[end] === '\\') {
          end += 2;
          continue;
        }
        if (segment[end] === '"') break;
        end += 1;
      }
      out += '""';
      i = end < segment.length ? end + 1 : segment.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function maskProseFlagQuotedValues(segment: string): string {
  return segment.replace(
    PROSE_FLAG_QUOTED_RE,
    (_full, prefix: string, flag: string, sep: string) => `${prefix}${flag}${sep}""`,
  );
}

/**
 * Builds the executable scan surface for `evaluateCommandGuards`:
 * - Splits shell pipelines/chains (`|`, `&&`, `||`, `;`, `\n`) so flags in one segment
 *   cannot bleed into another.
 * - Extracts command substitutions (`$(...)`, backticks) as executable segments so
 *   `echo "$(git push -f)"` can never bypass command guards.
 * - Masks quoted text arguments of read-only search/print utilities (`grep`, `rg`, `echo`, etc.)
 *   and pure prose flags (`-m`, `--message`, `--grep`, `--title`, `--notes`, `--body`) to prevent
 *   false positives like `tail log | grep -E "git push"` or `git commit -m "fix git push -f"`.
 */
export function buildCommandGuardScanSurface(command: string, depth = 0): string {
  const { segments, substitutions } = splitShellSegmentsAndSubstitutions(command);
  const lines: string[] = [];
  for (const segment of segments) {
    const bin = extractLeadingExecutable(segment);
    if (PURE_TEXT_DATA_BINS.has(bin)) {
      lines.push(maskQuotedLiterals(segment));
    } else {
      lines.push(maskProseFlagQuotedValues(segment));
    }
  }
  if (depth < 4) {
    for (const sub of substitutions) {
      const subSurface = buildCommandGuardScanSurface(sub, depth + 1);
      if (subSurface.length > 0) {
        lines.push(subSurface);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Evaluates declarative command guards against a shell command.
 * Priority: `deny` beats `confirm`.
 */
export function evaluateCommandGuards(
  command: string,
  policy: AgentPulsePolicy | undefined,
): CommandGuardMatch | undefined {
  if (policy === undefined || policy.commandGuards.length === 0) {
    return undefined;
  }
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const scanSurface = buildCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) {
    return undefined;
  }

  let confirmMatch: CommandGuardMatch | undefined;
  for (const rule of policy.commandGuards) {
    if (rule.enabled === false) continue;
    const regex = compileSafe(rule.pattern, 'u');
    if (regex === undefined) continue;
    const matched = regex.exec(scanSurface);
    if (matched === null) continue;
    const hit: CommandGuardMatch = { rule, matchedText: matched[0] ?? trimmed };
    if (rule.action === 'deny') {
      return hit;
    }
    if (confirmMatch === undefined) {
      confirmMatch = hit;
    }
  }
  return confirmMatch;
}

/**
 * Evaluates declarative code & protected-path redlines on mutated files.
 * Returns violations sorted with `red` before `amber`.
 */
export function evaluateCodeRules(
  mutatedFiles: readonly MutatedFileContent[],
  policy: AgentPulsePolicy | undefined,
): PolicyViolation[] {
  if (policy === undefined || policy.codeRules.length === 0 || mutatedFiles.length === 0) {
    return [];
  }

  const violations: PolicyViolation[] = [];
  for (const rule of policy.codeRules) {
    if (rule.enabled === false) continue;
    const forbidRegex =
      rule.forbidPattern !== undefined ? compileSafe(rule.forbidPattern, 'u') : undefined;
    const ignoreComments = rule.ignoreCommentLines !== false;

    for (const file of mutatedFiles) {
      const relPath = normalizePolicyPath(file.path);
      if (relPath.length === 0) continue;
      if (!matchAnyGlob(relPath, rule.files)) continue;
      if (matchAnyGlob(relPath, rule.exclude)) continue;

      const fileName = basenameOf(relPath);
      if (rule.protectPath === true) {
        violations.push({
          ruleId: rule.id,
          kind: 'path',
          severity: rule.severity,
          filePath: relPath,
          reason: `${rule.reason}（${fileName}）`,
          fixPrompt:
            rule.fixHint ??
            `文件 ${relPath} 命中受保护路径红线「${rule.id}」（${rule.reason}），请确认是否误改，如非必要请还原该文件改动。`,
          ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
        });
        continue;
      }

      if (forbidRegex === undefined || file.content === undefined || file.content.length === 0) {
        continue;
      }

      const lines = file.content.split(/\r?\n/u);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const rawLine = lines[idx] ?? '';
        if (ignoreComments && isCommentOnlyLine(rawLine)) {
          continue;
        }
        if (forbidRegex.test(rawLine)) {
          const lineNo = idx + 1;
          const snippet = clip(rawLine, 64);
          violations.push({
            ruleId: rule.id,
            kind: 'code',
            severity: rule.severity,
            filePath: relPath,
            line: lineNo,
            snippet,
            reason: `${rule.reason}（${fileName}:${lineNo}）`,
            fixPrompt:
              rule.fixHint ??
              `文件 ${relPath}:${lineNo} 触发仓库红线「${rule.id}」（${rule.reason}），命中代码：\`${snippet}\`。请按规范重构该处并重新校验。`,
            ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
          });
          // Report at most 1 hit per (rule, file) to avoid flooding the card
          break;
        }
      }
    }
  }

  return violations.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'red' ? -1 : 1;
    }
    return a.ruleId.localeCompare(b.ruleId);
  });
}

/**
 * Evaluates project delivery contracts: checks whether every active contract's
 * required verification regex patterns were satisfied by passing verify commands.
 */
export function evaluateDeliveryContracts(
  mutatedFilePaths: readonly string[],
  executedVerifies: readonly ExecutedVerifyCommand[],
  policy: AgentPulsePolicy | undefined,
): DeliveryContractGap[] {
  if (
    policy === undefined ||
    policy.deliveryContracts.length === 0 ||
    mutatedFilePaths.length === 0
  ) {
    return [];
  }

  const normalizedFiles = mutatedFilePaths
    .map(normalizePolicyPath)
    .filter((filePath) => filePath.length > 0);
  if (normalizedFiles.length === 0) {
    return [];
  }

  const passingCommands = executedVerifies
    .filter((entry) => entry.passed && entry.command.trim().length > 0)
    .map((entry) => entry.command);

  const gaps: DeliveryContractGap[] = [];
  for (const contract of policy.deliveryContracts) {
    if (contract.enabled === false) continue;
    const matchedFiles = normalizedFiles.filter(
      (filePath) =>
        matchAnyGlob(filePath, contract.whenModified) &&
        !matchAnyGlob(filePath, contract.exclude),
    );
    if (matchedFiles.length === 0) continue;

    const missingPatterns: string[] = [];
    for (const pattern of contract.requireVerify) {
      const regex = compileSafe(pattern, 'iu');
      if (regex === undefined) continue;
      const satisfied = passingCommands.some((cmd) => regex.test(cmd));
      if (!satisfied) {
        missingPatterns.push(pattern);
      }
    }

    if (missingPatterns.length > 0) {
      gaps.push({
        contractId: contract.id,
        label: contract.label,
        missingPatterns,
        matchedFiles,
        verifyHint: contract.verifyHint,
        ...(contract.assetId === undefined ? {} : { assetId: contract.assetId }),
      });
    }
  }

  return gaps;
}
