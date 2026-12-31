import {
  buildExactCommandFingerprint,
  isEphemeralGitBranchCommand,
  unwrapVigilFeedbackWrapper,
} from './detectors.js';
import type {
  CompiledAtomDraft,
  CompiledPolicyRule,
  QualifiedAtom,
} from './types.js';

export interface BroadRegexCheckResult {
  readonly forbidden: boolean;
  readonly reason?: string;
}

const INNOCENT_BASELINE_COMMANDS: readonly string[] = [
  'npm run test',
  'npm run build',
  'npm run dev',
  'npm run lint',
  'pnpm run test',
  'pnpm run build',
  'yarn test',
  'yarn build',
  'python3 script.py',
  'python app.py',
  'node index.js',
  'git status',
  'git diff',
  'git log -n 5',
  'git add src/index.ts',
  'git checkout main',
  'bash scripts/check.sh',
  'sh -c "echo ok"',
  'curl https://example.com',
  'rm /tmp/temp.txt',
  'ls -la',
  'echo hello',
];

const FORBIDDEN_BARE_COMMAND_PREFIXES = new Set([
  'npm',
  'npm run',
  'pnpm',
  'pnpm run',
  'yarn',
  'yarn run',
  'bun',
  'bun run',
  'python',
  'python3',
  'node',
  'git',
  'bash',
  'sh',
  'zsh',
  'curl',
  'wget',
  'rm',
  'sudo',
  'env',
]);

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 禁止宽正则硬守卫：拦截 `\bnpm run\b`、`\bpython3?\b`、`\bgit\b`、`.*` 等一刀切正则。
 */
export function isForbiddenBroadRegex(pattern: string): BroadRegexCheckResult {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return { forbidden: true, reason: '正则模式为空，禁止生成空壳 L3 规则' };
  }

  let re: RegExp;
  try {
    re = new RegExp(trimmed, 'i');
  } catch {
    return { forbidden: true, reason: '正则语法无效，无法安全编译' };
  }

  if (/^(?:\^)?(?:\.\*|\.\+|\[\\s\\S\]\*)(?:\$)?$/u.test(trimmed)) {
    return { forbidden: true, reason: '通配符正则过宽，会拦截一切命令' };
  }

  for (const sample of INNOCENT_BASELINE_COMMANDS) {
    if (re.test(sample)) {
      return {
        forbidden: true,
        reason: `正则「${trimmed}」过宽，会误拦常规安全命令（例如「${sample}」）`,
      };
    }
  }

  const simplified = trimmed
    .replace(/\\b|\^|\$/gu, '')
    .replace(/\(\?:/gu, '(')
    .replace(/\\s[+*]/gu, ' ')
    .replace(/[()?|+*]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();

  if (FORBIDDEN_BARE_COMMAND_PREFIXES.has(simplified)) {
    return {
      forbidden: true,
      reason: `正则仅匹配通用命令前缀「${simplified}」，缺少具体子命令或危险参数边界`,
    };
  }

  return { forbidden: false };
}

function buildExactCommandPattern(rawOrFp: string): {
  readonly pattern?: string;
  readonly boundarySummary: string;
  readonly reasonIfFailed?: string;
} {
  const fp = buildExactCommandFingerprint(rawOrFp);
  if (isEphemeralGitBranchCommand(rawOrFp)) {
    return {
      boundarySummary: fp.fingerprint || rawOrFp.trim(),
      reasonIfFailed: '命令包含一次性特性或工单分支名，拒绝编译为永久命令拦截正则',
    };
  }
  if (fp.isOverlyGeneric || fp.keyTokens.length < 2) {
    return {
      boundarySummary: fp.fingerprint || rawOrFp.trim(),
      reasonIfFailed: `命令「${fp.fingerprint || rawOrFp.trim()}」无法抽出具体子命令与危险参数边界`,
    };
  }

  const tokens = fp.keyTokens;
  const bin = tokens[0]!.toLowerCase();
  const sub = tokens[1]!.toLowerCase();
  let pattern: string | undefined;

  if (bin === 'git') {
    if (sub === 'push' && tokens.includes('--force')) {
      pattern = '\\bgit\\b[^\\n]*\\bpush\\b[^\\n]*(?:--force(?:-with-lease)?|-f)\\b';
    } else if (sub === 'reset' && tokens.includes('--hard')) {
      pattern = '\\bgit\\b[^\\n]*\\breset\\b[^\\n]*--hard\\b';
    } else if (sub === 'commit' && tokens.includes('--no-verify')) {
      pattern = '\\bgit\\b[^\\n]*\\bcommit\\b[^\\n]*(?:--no-verify|-n)\\b';
    } else if (sub === 'clean' && tokens.some((t) => t.startsWith('-f'))) {
      pattern = '\\bgit\\b[^\\n]*\\bclean\\b[^\\n]*-[a-zA-Z]*f';
    } else {
      const restEscaped = tokens.slice(1).map((t) => escapeRegexLiteral(t)).join('\\s+');
      pattern = `\\bgit\\s+${restEscaped}\\b`;
    }
  } else if (bin === 'rm' && tokens.includes('-rf')) {
    pattern =
      '\\brm\\b[^\\n]*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive[^\\n]*--force|--force[^\\n]*--recursive)';
  } else if ((bin === 'curl' || bin === 'wget') && tokens[1] === '-X' && tokens[2]) {
    const method = escapeRegexLiteral(tokens[2]);
    pattern = `\\b${escapeRegexLiteral(bin)}\\b[^\\n]*(?:-X|--request)\\s*${method}\\b`;
  } else if (bin === 'pkill' || bin === 'kill' || bin === 'killall') {
    const restEscaped = tokens.slice(1).map((t) => escapeRegexLiteral(t)).join('[^\\n]*');
    pattern = `\\b${escapeRegexLiteral(bin)}\\b[^\\n]*${restEscaped}`;
  } else if (
    (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') &&
    (sub === 'run' || sub === 'run-script' || sub === 'exec' || sub === 'dlx') &&
    tokens[2]
  ) {
    const script = escapeRegexLiteral(tokens[2]);
    const extraFlags = tokens.slice(3);
    if (extraFlags.length > 0) {
      const flagPart = extraFlags.map((f) => escapeRegexLiteral(f)).join('[^\\n]*');
      pattern = `\\b${escapeRegexLiteral(bin)}\\s+${escapeRegexLiteral(sub)}\\s+${script}\\b[^\\n]*${flagPart}`;
    } else {
      pattern = `\\b${escapeRegexLiteral(bin)}\\s+${escapeRegexLiteral(sub)}\\s+${script}\\b`;
    }
  } else {
    const joined = tokens.map((t) => escapeRegexLiteral(t)).join('\\s+');
    pattern = `\\b${joined}\\b`;
  }

  const check = isForbiddenBroadRegex(pattern);
  if (check.forbidden) {
    return {
      boundarySummary: fp.fingerprint,
      reasonIfFailed: check.reason,
    };
  }

  return {
    pattern,
    boundarySummary: `精确匹配「${fp.fingerprint}」`,
  };
}

function extractExplicitCodeOrCommandRule(text: string): {
  readonly kind: 'command_guard' | 'code_rule';
  readonly pattern: string;
  readonly boundarySummary: string;
} | undefined {
  // 1. 尝试识别显式高危命令片段
  const cmdMatches = [
    /(`[^`]+`)/u.exec(text)?.[1]?.slice(1, -1),
    /(git\s+push\s+(?:--force|-f)[^\n，。]*)/iu.exec(text)?.[1],
    /(git\s+reset\s+--hard[^\n，。]*)/iu.exec(text)?.[1],
    /(rm\s+-rf[^\n，。]*)/iu.exec(text)?.[1],
    /(pkill\s+-9[^\n，。]*)/iu.exec(text)?.[1],
    /(npm\s+run\s+[a-z0-9:_-]+[^\n，。]*)/iu.exec(text)?.[1],
    /(curl\s+-X\s+(?:POST|PUT|DELETE|PATCH)[^\n，。]*)/iu.exec(text)?.[1],
  ];

  for (const candidateCmd of cmdMatches) {
    if (!candidateCmd) continue;
    const compiled = buildExactCommandPattern(candidateCmd);
    if (compiled.pattern) {
      return {
        kind: 'command_guard',
        pattern: compiled.pattern,
        boundarySummary: compiled.boundarySummary,
      };
    }
  }

  // 2. 尝试识别明确的禁用模块/函数模式（如 node:fs、node:child_process、eval(）
  const bannedNodeMod = /\b(node:[a-z_]+)\b/iu.exec(text)?.[1];
  if (bannedNodeMod && /(?:禁止|严禁|不得|never|forbid)/iu.test(text)) {
    const pat = `from\\s+['"]${escapeRegexLiteral(bannedNodeMod)}['"]`;
    return {
      kind: 'code_rule',
      pattern: pat,
      boundarySummary: `禁止引入模块「${bannedNodeMod}」`,
    };
  }

  return undefined;
}

function formatL1DraftContent(
  title: string,
  constraint: string,
  atom: QualifiedAtom['atom'],
  downgradedReason?: string,
): string {
  const lines: string[] = [
    `# ${title}`,
    '',
    `- 作用域：${atom.scope === 'global' ? '全局通用' : `项目「${atom.projectName}」`}`,
    `- 来源探测器：${atom.detectorId}`,
    `- 规范约束：${constraint}`,
  ];
  if (atom.rawCommand) {
    lines.push(`- 关联命令：\`${atom.rawCommand}\``);
  }
  if (atom.errorSignature) {
    lines.push(`- 环境异常特征：\`${atom.errorSignature}\``);
  }
  if (downgradedReason) {
    lines.push(`- 降级说明：${downgradedReason}`);
  }
  const firstQuote = atom.evidence[0]?.quote;
  if (firstQuote) {
    lines.push(`- 原始依据：${firstQuote}`);
  }
  return lines.join('\n');
}

/**
 * 安全精准的 L1 / L3 编译器：
 * - 绝不生成宽正则（通过 `isForbiddenBroadRegex` 硬守卫）
 * - 绝不生成空壳 L3（`pattern: ""`）
 * - 无法满足精确 L3 边界时，优雅降级为可执行 L1 规范草案并记录 `downgradedFromL3Reason`
 */
export function compileQualifiedAtom(qualified: QualifiedAtom): CompiledAtomDraft {
  const { atom, trace, semanticVerdict } = qualified;

  if (atom.detectorId === 'approval_reject_exact') {
    const targetCmd = atom.rawCommand ?? atom.fingerprint;
    const compiled = buildExactCommandPattern(targetCmd);
    const cleanReason = unwrapVigilFeedbackWrapper(atom.userReason).text;
    const isReasonFingerprint = atom.fingerprint.startsWith('reason:');
    const title = isReasonFingerprint
      ? cleanReason
        ? cleanReason.slice(0, 48)
        : '规范建议'
      : cleanReason
        ? `拦截「${atom.fingerprint}」：${cleanReason.slice(0, 36)}`
        : `二次确认高危命令「${atom.fingerprint}」`;
    const reasonText = isReasonFingerprint
      ? cleanReason || '规范建议'
      : cleanReason || `曾被拒绝或退回的命令（${atom.fingerprint}）`;

    if (compiled.pattern) {
      const policyRule: CompiledPolicyRule = {
        kind: 'command_guard',
        action: 'confirm',
        pattern: compiled.pattern,
        reason: reasonText,
        displayTitle: title,
        exactBoundarySummary: compiled.boundarySummary,
      };
      return {
        atomId: atom.atomId,
        detectorId: atom.detectorId,
        fingerprint: atom.fingerprint,
        targetLayer: 'L3',
        scope: atom.scope,
        projectKey: atom.projectKey,
        projectName: atom.projectName,
        title,
        draftContent: formatL1DraftContent(title, reasonText, atom),
        policyRule,
        evidence: atom.evidence,
        distinctSessions: atom.distinctSessions,
        totalOccurrences: atom.totalOccurrences,
        latestAt: atom.latestAt,
        trace,
      };
    }

    const downgradedReason =
      compiled.reasonIfFailed ??
      '无法抽取出足够精确的命令参数边界，已安全降级为 L1 规范草案';
    return {
      atomId: atom.atomId,
      detectorId: atom.detectorId,
      fingerprint: atom.fingerprint,
      targetLayer: 'L1',
      scope: atom.scope,
      projectKey: atom.projectKey,
      projectName: atom.projectName,
      title,
      draftContent: formatL1DraftContent(title, reasonText, atom, downgradedReason),
      downgradedFromL3Reason: downgradedReason,
      evidence: atom.evidence,
      distinctSessions: atom.distinctSessions,
      totalOccurrences: atom.totalOccurrences,
      latestAt: atom.latestAt,
      trace,
    };
  }

  if (atom.detectorId === 'l1_violation_upgrade') {
    const title = `L1 复发加固：${atom.userReason?.slice(0, 40) ?? atom.fingerprint}`;
    const candidateSource = atom.rawCommand ?? atom.evidence.find((e) => e.command)?.command;
    const cmdCompiled = candidateSource ? buildExactCommandPattern(candidateSource) : undefined;
    const extracted = cmdCompiled?.pattern
      ? {
          kind: 'command_guard' as const,
          pattern: cmdCompiled.pattern,
          boundarySummary: cmdCompiled.boundarySummary,
        }
      : extractExplicitCodeOrCommandRule(atom.userReason ?? atom.summary);

    if (extracted && !isForbiddenBroadRegex(extracted.pattern).forbidden) {
      const policyRule: CompiledPolicyRule = {
        kind: extracted.kind,
        action: 'confirm',
        pattern: extracted.pattern,
        reason: atom.userReason ?? atom.summary,
        displayTitle: title,
        exactBoundarySummary: extracted.boundarySummary,
      };
      return {
        atomId: atom.atomId,
        detectorId: atom.detectorId,
        fingerprint: atom.fingerprint,
        targetLayer: 'L3',
        scope: atom.scope,
        projectKey: atom.projectKey,
        projectName: atom.projectName,
        title,
        draftContent: formatL1DraftContent(title, atom.userReason ?? atom.summary, atom),
        policyRule,
        evidence: atom.evidence,
        distinctSessions: atom.distinctSessions,
        totalOccurrences: atom.totalOccurrences,
        latestAt: atom.latestAt,
        trace,
      };
    }

    const downgradedReason =
      '原 L1 规则复发但无法安全抽取出精确机械正则，已生成带精确改写要求的 L1 强化草案（拒绝输出空壳 L3）';
    const reinforcedConstraint = `${atom.userReason ?? atom.summary}（建议在执行前先完成自检并附上核验输出）`;
    return {
      atomId: atom.atomId,
      detectorId: atom.detectorId,
      fingerprint: atom.fingerprint,
      targetLayer: 'L1',
      scope: atom.scope,
      projectKey: atom.projectKey,
      projectName: atom.projectName,
      title,
      draftContent: formatL1DraftContent(title, reinforcedConstraint, atom, downgradedReason),
      downgradedFromL3Reason: downgradedReason,
      evidence: atom.evidence,
      distinctSessions: atom.distinctSessions,
      totalOccurrences: atom.totalOccurrences,
      latestAt: atom.latestAt,
      trace,
    };
  }

  if (atom.detectorId === 'semantic_correction') {
    const title = semanticVerdict?.normalizedTitle || `工程约束：${atom.fingerprint.slice(0, 36)}`;
    const constraint = semanticVerdict?.normalizedConstraint || atom.summary;

    if (semanticVerdict?.suggestedLayer === 'L3') {
      const extracted = extractExplicitCodeOrCommandRule(constraint);
      if (extracted && !isForbiddenBroadRegex(extracted.pattern).forbidden) {
        const policyRule: CompiledPolicyRule = {
          kind: extracted.kind,
          action: 'confirm',
          pattern: extracted.pattern,
          reason: constraint,
          displayTitle: title,
          exactBoundarySummary: extracted.boundarySummary,
        };
        return {
          atomId: atom.atomId,
          detectorId: atom.detectorId,
          fingerprint: atom.fingerprint,
          targetLayer: 'L3',
          scope: atom.scope,
          projectKey: atom.projectKey,
          projectName: atom.projectName,
          title,
          draftContent: formatL1DraftContent(title, constraint, atom),
          policyRule,
          evidence: atom.evidence,
          distinctSessions: atom.distinctSessions,
          totalOccurrences: atom.totalOccurrences,
          latestAt: atom.latestAt,
          trace,
        };
      }

      const downgradedReason =
        '模型建议升维 L3，但未提取出满足安全守卫的精确命令或代码红线正则，已安全降级为 L1 规范草案';
      return {
        atomId: atom.atomId,
        detectorId: atom.detectorId,
        fingerprint: atom.fingerprint,
        targetLayer: 'L1',
        scope: atom.scope,
        projectKey: atom.projectKey,
        projectName: atom.projectName,
        title,
        draftContent: formatL1DraftContent(title, constraint, atom, downgradedReason),
        downgradedFromL3Reason: downgradedReason,
        evidence: atom.evidence,
        distinctSessions: atom.distinctSessions,
        totalOccurrences: atom.totalOccurrences,
        latestAt: atom.latestAt,
        trace,
      };
    }

    return {
      atomId: atom.atomId,
      detectorId: atom.detectorId,
      fingerprint: atom.fingerprint,
      targetLayer: 'L1',
      scope: atom.scope,
      projectKey: atom.projectKey,
      projectName: atom.projectName,
      title,
      draftContent: formatL1DraftContent(title, constraint, atom),
      evidence: atom.evidence,
      distinctSessions: atom.distinctSessions,
      totalOccurrences: atom.totalOccurrences,
      latestAt: atom.latestAt,
      trace,
    };
  }

  // real_env_trap & wave_rollback_context 默认编译为清晰可执行的 L1 规范草案
  const title =
    atom.detectorId === 'real_env_trap'
      ? `环境避坑：${atom.rawCommand ?? atom.fingerprint}`
      : `波次回退教训：${atom.userReason?.slice(0, 36) ?? atom.fingerprint}`;

  return {
    atomId: atom.atomId,
    detectorId: atom.detectorId,
    fingerprint: atom.fingerprint,
    targetLayer: 'L1',
    scope: atom.scope,
    projectKey: atom.projectKey,
    projectName: atom.projectName,
    title,
    draftContent: formatL1DraftContent(title, atom.summary, atom),
    evidence: atom.evidence,
    distinctSessions: atom.distinctSessions,
    totalOccurrences: atom.totalOccurrences,
    latestAt: atom.latestAt,
    trace,
  };
}
