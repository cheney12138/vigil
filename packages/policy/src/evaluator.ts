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

  let confirmMatch: CommandGuardMatch | undefined;
  for (const rule of policy.commandGuards) {
    if (rule.enabled === false) continue;
    const regex = compileSafe(rule.pattern, 'u');
    if (regex === undefined) continue;
    const matched = regex.exec(trimmed);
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
