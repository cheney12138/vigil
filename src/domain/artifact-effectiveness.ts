import type { ArtifactEffectivenessReport } from './managed-artifacts.js';
import type {
  AssetCandidate,
  AssetShadowReplayConfidence,
  AssetShadowReplaySummary,
} from './types.js';

// ============================================================================
// Pure Domain Trust & Effectiveness Engine (Zero Node I/O, Zero LLM)
//
// 职责：
// 1. 事后生效成绩单（Post-Enable Scorecard）：
//    - L1 规范手册：落地前后同类坑复发数对比 + 破戒升格判断
//    - L2 可执行脚本：落地后真实调用次数 + 节省耗时 + 休眠淘汰
//    - L3 物理门禁：真实拦截数（deny/confirm）+ 用户放行误杀率（allow）
// 2. 事前历史回放（Pre-Enable Shadow Replay）：
//    - 基于候选规则从过去 30 天历史调用中做确定性回放，量化精准命中与潜在误伤。
// ============================================================================

export const DEFAULT_DORMANT_MIN_DAYS = 14;
export const DEFAULT_HIGH_NOISE_MIN_OVERRIDES = 2;
export const DEFAULT_HIGH_NOISE_RATE_THRESHOLD = 0.3;
export const DEFAULT_SHADOW_REPLAY_WINDOW_DAYS = 30;
export const DEFAULT_ESTIMATED_SAVED_SECONDS_PER_SKILL_RUN = 25;

export interface L1RuleEffectivenessInput {
  readonly activeDays: number;
  readonly beforeRecurrenceCount: number;
  readonly afterRecurrenceCount: number;
  readonly assetStatus?: string;
  readonly violationCount?: number;
  readonly dormantMinDays?: number;
}

export interface L2SkillEffectivenessInput {
  readonly activeDays: number;
  readonly skillInvocationCount: number;
  readonly savedSecondsPerRun?: number;
  readonly dormantMinDays?: number;
}

export interface L3GuardEffectivenessInput {
  readonly activeDays: number;
  readonly denyCount: number;
  readonly confirmCount: number;
  readonly overrideAllowCount: number;
  /** 人工确认（confirm）规则经用户审查后点击允许的次数，属正常把关，不计入误拦。 */
  readonly confirmAllowCount?: number;
  readonly lastHitAt?: number;
  readonly dormantMinDays?: number;
  readonly highNoiseMinOverrides?: number;
  readonly highNoiseRateThreshold?: number;
}

export interface ReplayInvocationSample {
  readonly toolName: string;
  readonly actionKind: string;
  readonly rawCommand?: string | null;
  readonly cmdSkeleton?: string | null;
  readonly primaryTarget?: string | null;
  readonly errorSnippet?: string | null;
  readonly isError: boolean;
  readonly projectKey?: string | null;
  readonly timestamp: number;
}

export interface CandidateReplayMatcher {
  readonly kind: 'command' | 'code_rule' | 'target_or_snippet';
  readonly projectKey?: string;
  readonly regex?: RegExp;
  readonly fileRegex?: RegExp;
  readonly commandPrefixes: readonly string[];
  readonly keywords: readonly string[];
}

export interface BuildShadowReplayInput {
  readonly windowDays: number;
  readonly scannedInvocations: number;
  readonly matchedFailureCount: number;
  readonly potentialFalsePositiveCount: number;
  readonly estimatedAvoidedTokens: number;
  readonly sampleMatches?: readonly string[];
  readonly replayKind?: 'guard' | 'skill_automation' | 'delivery_contract';
}

function clampNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function formatCompactTokens(tokens: number): string {
  const n = clampNonNegativeInt(tokens);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return `${n}`;
}

export function safeCompileRegex(pattern: string, flags = 'i'): RegExp | undefined {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed.length > 240) {
    return undefined;
  }
  try {
    return new RegExp(trimmed, flags);
  } catch {
    return undefined;
  }
}

export function computeActiveDays(createdAtMs: number | undefined, nowMs: number): number {
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    return 0;
  }
  const normalized = createdAtMs < 1_000_000_000_000 ? createdAtMs * 1_000 : createdAtMs;
  const delta = Math.max(0, nowMs - normalized);
  return Math.floor(delta / 86_400_000);
}

export function evaluateL1RuleEffectiveness(
  input: L1RuleEffectivenessInput,
): ArtifactEffectivenessReport {
  const activeDays = clampNonNegativeInt(input.activeDays);
  const before = clampNonNegativeInt(input.beforeRecurrenceCount);
  const after = Math.max(
    clampNonNegativeInt(input.afterRecurrenceCount),
    clampNonNegativeInt(input.violationCount),
  );
  const dormantMinDays = input.dormantMinDays ?? DEFAULT_DORMANT_MIN_DAYS;
  const recurrenceDeltaRatio =
    before > 0 ? round4((after - before) / before) : undefined;

  const isViolatedStatus = input.assetStatus === 'violated';
  if (isViolatedStatus || (after >= 2 && (before === 0 || after >= before * 0.5))) {
    const times = Math.max(1, after);
    return {
      status: 'violated',
      badgeLabel: `破戒 ${times} 次 · 建议升 L3`,
      detail:
        before > 0
          ? `落地前踩坑 ${before} 次，落地后仍复发 ${times} 次，软规范未能约束住 Agent`
          : `落地后同类问题仍复发 ${times} 次，建议升级为 L3 物理门禁拦截`,
      suggestedAction: 'upgrade_l3',
      activeDays,
      beforeRecurrenceCount: before,
      afterRecurrenceCount: times,
      ...(recurrenceDeltaRatio !== undefined ? { recurrenceDeltaRatio } : {}),
    };
  }

  if (before >= 2 && after === 0 && activeDays >= 3) {
    return {
      status: 'effective',
      badgeLabel: '有效 · 复发 -100%',
      detail: `落地前 30 天踩坑 ${before} 次，落地 ${activeDays} 天以来 0 复发`,
      activeDays,
      beforeRecurrenceCount: before,
      afterRecurrenceCount: 0,
      recurrenceDeltaRatio: -1,
    };
  }

  if (before >= 2 && after < before) {
    const dropPct = Math.round(((before - after) / before) * 100);
    return {
      status: 'effective',
      badgeLabel: `有效 · 复发 -${dropPct}%`,
      detail: `落地前踩坑 ${before} 次 → 落地后降至 ${after} 次（下降 ${dropPct}%）`,
      activeDays,
      beforeRecurrenceCount: before,
      afterRecurrenceCount: after,
      ...(recurrenceDeltaRatio !== undefined ? { recurrenceDeltaRatio } : {}),
    };
  }

  if (activeDays >= dormantMinDays && before === 0 && after === 0) {
    return {
      status: 'dormant',
      badgeLabel: `休眠 ${activeDays} 天`,
      detail: `已运行 ${activeDays} 天且无关联场景复发记录，如不再需要可卸载减负`,
      suggestedAction: 'uninstall_dormant',
      activeDays,
      beforeRecurrenceCount: 0,
      afterRecurrenceCount: 0,
    };
  }

  return {
    status: 'observing',
    badgeLabel: activeDays > 0 ? `观察中 (${activeDays}d)` : '刚落地观察',
    detail:
      before > 0
        ? `落地前踩坑 ${before} 次，当前落地 ${activeDays} 天（落地后复发 ${after} 次），持续追踪中`
        : `落地 ${activeDays} 天，等待更多同类任务样本验证生效情况`,
    activeDays,
    beforeRecurrenceCount: before,
    afterRecurrenceCount: after,
    ...(recurrenceDeltaRatio !== undefined ? { recurrenceDeltaRatio } : {}),
  };
}

export function evaluateL2SkillEffectiveness(
  input: L2SkillEffectivenessInput,
): ArtifactEffectivenessReport {
  const activeDays = clampNonNegativeInt(input.activeDays);
  const count = clampNonNegativeInt(input.skillInvocationCount);
  const savedSecondsPerRun =
    input.savedSecondsPerRun ?? DEFAULT_ESTIMATED_SAVED_SECONDS_PER_SKILL_RUN;
  const dormantMinDays = input.dormantMinDays ?? DEFAULT_DORMANT_MIN_DAYS;

  if (count >= 1) {
    const estimatedSavedSeconds = count * savedSecondsPerRun;
    const savedLabel =
      estimatedSavedSeconds >= 60
        ? `约 ${(estimatedSavedSeconds / 60).toFixed(1)} 分钟`
        : `约 ${estimatedSavedSeconds} 秒`;
    return {
      status: 'effective',
      badgeLabel: `已调用 ${count} 次`,
      detail: `落地后已被真实调用 ${count} 次，替代多步手工试错（估算省时 ${savedLabel}）`,
      activeDays,
      skillInvocationCount: count,
      estimatedSavedSeconds,
    };
  }

  if (activeDays >= dormantMinDays) {
    return {
      status: 'dormant',
      badgeLabel: `休眠 ${activeDays} 天 · 0 调用`,
      detail: `已挂载 ${activeDays} 天但尚未被 Agent 调用过，可考虑卸载精简技能列表`,
      suggestedAction: 'uninstall_dormant',
      activeDays,
      skillInvocationCount: 0,
      estimatedSavedSeconds: 0,
    };
  }

  return {
    status: 'observing',
    badgeLabel: activeDays > 0 ? `待调用 (${activeDays}d)` : '刚部署待调用',
    detail: `已部署 ${activeDays} 天，等待 Agent 在匹配任务中首次调用验证`,
    activeDays,
    skillInvocationCount: 0,
    estimatedSavedSeconds: 0,
  };
}

export function evaluateL3GuardEffectiveness(
  input: L3GuardEffectivenessInput,
): ArtifactEffectivenessReport {
  const activeDays = clampNonNegativeInt(input.activeDays);
  const denyCount = clampNonNegativeInt(input.denyCount);
  const confirmCount = clampNonNegativeInt(input.confirmCount);
  const confirmAllowCount = clampNonNegativeInt(input.confirmAllowCount);
  const overrideAllowCount = clampNonNegativeInt(input.overrideAllowCount);
  const dormantMinDays = input.dormantMinDays ?? DEFAULT_DORMANT_MIN_DAYS;
  const highNoiseMinOverrides =
    input.highNoiseMinOverrides ?? DEFAULT_HIGH_NOISE_MIN_OVERRIDES;
  const highNoiseRateThreshold =
    input.highNoiseRateThreshold ?? DEFAULT_HIGH_NOISE_RATE_THRESHOLD;

  const effectiveConfirmCount = confirmCount + confirmAllowCount;
  const enforcedHits = denyCount + effectiveConfirmCount;
  const totalHits = enforcedHits + overrideAllowCount;

  if (totalHits === 0) {
    if (activeDays >= dormantMinDays) {
      return {
        status: 'dormant',
        badgeLabel: `零触发 (${activeDays}d)`,
        detail: `已守护 ${activeDays} 天且 0 次触发，若历史隐患已根治可归档卸载`,
        suggestedAction: 'uninstall_dormant',
        activeDays,
        denyCount: 0,
        confirmCount: 0,
        overrideAllowCount: 0,
      };
    }
    return {
      status: 'observing',
      badgeLabel: activeDays > 0 ? `待命观察 (${activeDays}d)` : '已就绪待命',
      detail: `规则已生效 ${activeDays} 天，暂未触发，命中后将自动统计拦截与人工确认记录`,
      activeDays,
      denyCount: 0,
      confirmCount: 0,
      overrideAllowCount: 0,
    };
  }

  const precisionRate = round4(enforcedHits / totalHits);
  const overrideRate = round4(overrideAllowCount / totalHits);
  const precisionPct = Math.round(precisionRate * 100);
  const overridePct = Math.round(overrideRate * 100);

  if (
    overrideAllowCount >= highNoiseMinOverrides &&
    overrideRate > highNoiseRateThreshold
  ) {
    return {
      status: 'high_noise',
      badgeLabel: `误拦偏高 ${overridePct}% · 建议收窄`,
      detail: `共触发 ${totalHits} 次，其中强制拦截规则被人工放行 ${overrideAllowCount} 次（有效拦截率 ${precisionPct}%），规则偏严建议收窄条件或调整为确认`,
      suggestedAction: 'narrow_or_remove',
      activeDays,
      denyCount,
      confirmCount: effectiveConfirmCount,
      overrideAllowCount,
      precisionRate,
      ...(input.lastHitAt !== undefined && input.lastHitAt > 0
        ? { lastHitAt: input.lastHitAt }
        : {}),
    };
  }

  let badgeLabel: string;
  if (overrideAllowCount === 0) {
    if (denyCount > 0 && effectiveConfirmCount > 0) {
      badgeLabel = `已拦截 ${denyCount} 次 · 人工确认 ${effectiveConfirmCount} 次`;
    } else if (denyCount > 0) {
      badgeLabel = `已拦截 ${denyCount} 次`;
    } else {
      badgeLabel = `人工确认 ${effectiveConfirmCount} 次`;
    }
  } else {
    badgeLabel =
      denyCount > 0
        ? `已拦截 ${denyCount} 次 · 有效率 ${precisionPct}%`
        : `人工确认 ${effectiveConfirmCount} 次`;
  }

  const detailParts: string[] = [];
  if (denyCount > 0) detailParts.push(`直接拦截 ${denyCount} 次`);
  if (confirmAllowCount > 0) detailParts.push(`人工确认放行 ${confirmAllowCount} 次`);
  if (confirmCount > 0) {
    detailParts.push(
      `${confirmAllowCount > 0 ? '弹窗待确认' : '弹窗确认'} ${confirmCount} 次`,
    );
  }
  if (overrideAllowCount > 0) detailParts.push(`强制规则豁免放行 ${overrideAllowCount} 次`);
  const detail =
    overrideAllowCount > 0
      ? `${detailParts.join(' · ')}（有效率 ${precisionPct}%）`
      : `${detailParts.join(' · ')}，正常把关生效中`;

  return {
    status: 'effective',
    badgeLabel,
    detail,
    activeDays,
    denyCount,
    confirmCount: effectiveConfirmCount,
    overrideAllowCount,
    precisionRate,
    ...(input.lastHitAt !== undefined && input.lastHitAt > 0
      ? { lastHitAt: input.lastHitAt }
      : {}),
  };
}

function extractRegexFromDraft(draftContent: string): {
  pattern?: string;
  filePattern?: string;
} {
  const trimmed = draftContent.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const directPattern =
        typeof parsed['pattern'] === 'string'
          ? parsed['pattern']
          : typeof parsed['commandPattern'] === 'string'
            ? parsed['commandPattern']
            : typeof parsed['match'] === 'string'
              ? parsed['match']
              : undefined;
      const directFile =
        typeof parsed['filePattern'] === 'string'
          ? parsed['filePattern']
          : typeof parsed['pathPattern'] === 'string'
            ? parsed['pathPattern']
            : undefined;
      if (directPattern !== undefined || directFile !== undefined) {
        return {
          ...(directPattern !== undefined ? { pattern: directPattern } : {}),
          ...(directFile !== undefined ? { filePattern: directFile } : {}),
        };
      }
      const guards = parsed['commandGuards'];
      if (Array.isArray(guards) && guards.length > 0 && typeof guards[0] === 'object' && guards[0] !== null) {
        const first = guards[0] as Record<string, unknown>;
        if (typeof first['pattern'] === 'string') {
          return { pattern: first['pattern'] };
        }
      }
      const codeRules = parsed['codeRules'];
      if (Array.isArray(codeRules) && codeRules.length > 0 && typeof codeRules[0] === 'object' && codeRules[0] !== null) {
        const first = codeRules[0] as Record<string, unknown>;
        return {
          ...(typeof first['pattern'] === 'string' ? { pattern: first['pattern'] } : {}),
          ...(typeof first['filePattern'] === 'string' ? { filePattern: first['filePattern'] } : {}),
        };
      }
      if (parsed['kind'] === 'deliveryContract' && typeof parsed['rule'] === 'object' && parsed['rule'] !== null) {
        const rule = parsed['rule'] as Record<string, unknown>;
        const requireVerify = Array.isArray(rule['requireVerify'])
          ? rule['requireVerify'].filter((x): x is string => typeof x === 'string' && x.trim().length >= 3)
          : [];
        if (requireVerify.length > 0) {
          const escaped = requireVerify
            .slice(0, 6)
            .map((cmd) => cmd.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
          return { pattern: escaped.join('|') };
        }
      }
    } catch {
      // Fallback to text extraction below
    }
  }

  const patternMatch = trimmed.match(/"(?:pattern|commandPattern|match)"\s*:\s*"([^"]{2,200})"/u);
  const fileMatch = trimmed.match(/"(?:filePattern|pathPattern)"\s*:\s*"([^"]{2,160})"/u);
  return {
    ...(patternMatch?.[1] ? { pattern: patternMatch[1].replace(/\\\\/g, '\\') } : {}),
    ...(fileMatch?.[1] ? { filePattern: fileMatch[1].replace(/\\\\/g, '\\') } : {}),
  };
}

const GENERIC_COMMAND_TOKENS = new Set([
  'cd',
  'ls',
  'cat',
  'echo',
  'pwd',
  'true',
  'false',
  'bash',
  'sh',
  'zsh',
  'env',
  'sudo',
  'run',
  'exec',
]);

function extractCommandPrefixes(text: string): string[] {
  const results = new Set<string>();
  const pushSegment = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length < 3 || trimmed.startsWith('#')) return;
    if (/^(set\s+-|export\s+|if\s+|fi\b|then\b|else\b|done\b|for\s+|while\s+|#!\s*\/)/i.test(trimmed)) {
      return;
    }
    const firstSegment = trimmed.split(/[|;&]/u)[0]?.trim() ?? '';
    const tokens = firstSegment.split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) return;
    const head = tokens[0]!.toLowerCase();
    if (GENERIC_COMMAND_TOKENS.has(head) && tokens.length === 1) return;
    const prefix = tokens.slice(0, Math.min(3, tokens.length)).join(' ').toLowerCase();
    if (prefix.length >= 4) {
      results.add(prefix);
    }
  };

  // 提取 fenced bash/sh/zsh 代码块中的真实命令（用于 L2 可执行脚本）
  const fencedBlocks = text.matchAll(/```(?:bash|sh|zsh)?\s*\n([\s\S]*?)```/gu);
  for (const block of fencedBlocks) {
    for (const line of (block[1] ?? '').split('\n')) {
      pushSegment(line);
    }
  }

  const backtickMatches = text.matchAll(/`([^`\n]{3,90})`/gu);
  for (const m of backtickMatches) {
    pushSegment(m[1] ?? '');
  }
  return Array.from(results).slice(0, 6);
}

function extractFallbackKeywords(candidate: AssetCandidate): string[] {
  const pool = [
    candidate.title,
    ...candidate.evidences.slice(0, 3).map((e) => `${e.quote} ${e.contextNote ?? ''}`),
  ].join(' ');
  const tokens = pool
    .toLowerCase()
    .split(/[\s"'`(),;:{}\[\]<>]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && /[a-z0-9_./-]/u.test(t) && !GENERIC_COMMAND_TOKENS.has(t));
  return Array.from(new Set(tokens)).slice(0, 6);
}

export function extractCandidateReplayMatcher(
  candidate: AssetCandidate,
): CandidateReplayMatcher {
  const projectKey = candidate.scope === 'project' ? candidate.projectKey : undefined;
  const extracted = extractRegexFromDraft(candidate.draftContent);
  const compiledRegex =
    extracted.pattern !== undefined ? safeCompileRegex(extracted.pattern, 'i') : undefined;
  const compiledFileRegex =
    extracted.filePattern !== undefined ? safeCompileRegex(extracted.filePattern, 'i') : undefined;

  const isCodeRule =
    compiledFileRegex !== undefined ||
    (candidate.exportKind === 'l3_hook' && /"codeRules"\s*:/u.test(candidate.draftContent));
  if (isCodeRule) {
    return {
      kind: 'code_rule',
      ...(projectKey !== undefined ? { projectKey } : {}),
      ...(compiledRegex !== undefined ? { regex: compiledRegex } : {}),
      ...(compiledFileRegex !== undefined ? { fileRegex: compiledFileRegex } : {}),
      commandPrefixes: [],
      keywords: extractFallbackKeywords(candidate),
    };
  }

  const commandPrefixes = [
    ...extractCommandPrefixes(candidate.draftContent),
    ...extractCommandPrefixes(candidate.evidences.map((e) => e.quote).join('\n')),
  ];
  const uniquePrefixes = Array.from(new Set(commandPrefixes)).slice(0, 6);

  const isCommandOriented =
    candidate.exportKind === 'l3_hook' ||
    candidate.exportKind === 'l2_skill' ||
    compiledRegex !== undefined ||
    uniquePrefixes.length > 0;

  if (isCommandOriented) {
    return {
      kind: 'command',
      ...(projectKey !== undefined ? { projectKey } : {}),
      ...(compiledRegex !== undefined ? { regex: compiledRegex } : {}),
      commandPrefixes: uniquePrefixes,
      keywords: extractFallbackKeywords(candidate),
    };
  }

  return {
    kind: 'target_or_snippet',
    ...(projectKey !== undefined ? { projectKey } : {}),
    commandPrefixes: uniquePrefixes,
    keywords: extractFallbackKeywords(candidate),
  };
}

export function matchesInvocationForReplay(
  matcher: CandidateReplayMatcher,
  inv: ReplayInvocationSample,
): { matched: boolean; sampleText?: string } {
  if (
    matcher.projectKey !== undefined &&
    inv.projectKey !== undefined &&
    inv.projectKey !== null &&
    inv.projectKey !== matcher.projectKey
  ) {
    return { matched: false };
  }

  if (matcher.kind === 'code_rule') {
    const isMutate =
      inv.actionKind === 'write' ||
      inv.actionKind === 'edit' ||
      /write|edit|patch|replace/i.test(inv.toolName);
    if (!isMutate) {
      return { matched: false };
    }
    const target = (inv.primaryTarget ?? '').trim();
    if (matcher.fileRegex !== undefined && target.length > 0) {
      if (matcher.fileRegex.test(target)) {
        return { matched: true, sampleText: target };
      }
      return { matched: false };
    }
    if (matcher.regex !== undefined) {
      const haystack = `${target} ${inv.errorSnippet ?? ''}`;
      if (matcher.regex.test(haystack)) {
        return { matched: true, sampleText: target || inv.toolName };
      }
    }
    return { matched: false };
  }

  if (matcher.kind === 'command') {
    const rawCmd = (inv.rawCommand ?? inv.cmdSkeleton ?? '').trim();
    if (rawCmd.length === 0) {
      return { matched: false };
    }
    if (matcher.regex !== undefined) {
      if (matcher.regex.test(rawCmd)) {
        return { matched: true, sampleText: rawCmd };
      }
      return { matched: false };
    }
    const lowerCmd = rawCmd.toLowerCase();
    for (const prefix of matcher.commandPrefixes) {
      if (lowerCmd.includes(prefix)) {
        return { matched: true, sampleText: rawCmd };
      }
    }
    return { matched: false };
  }

  // target_or_snippet fallback: require strong signal on error/target
  const haystack = `${inv.rawCommand ?? ''} ${inv.primaryTarget ?? ''} ${inv.errorSnippet ?? ''}`.toLowerCase();
  if (haystack.trim().length === 0 || matcher.keywords.length === 0) {
    return { matched: false };
  }
  let hits = 0;
  for (const kw of matcher.keywords) {
    if (haystack.includes(kw)) {
      hits += 1;
    }
  }
  const required = matcher.keywords.length >= 2 ? 2 : 1;
  if (hits >= required) {
    const sample = (inv.rawCommand ?? inv.primaryTarget ?? inv.errorSnippet ?? '').trim();
    return { matched: true, ...(sample.length > 0 ? { sampleText: sample } : {}) };
  }
  return { matched: false };
}

export function buildShadowReplaySummary(
  input: BuildShadowReplayInput,
): AssetShadowReplaySummary {
  const windowDays = Math.max(1, clampNonNegativeInt(input.windowDays));
  const scannedInvocations = clampNonNegativeInt(input.scannedInvocations);
  const matchedFailureCount = clampNonNegativeInt(input.matchedFailureCount);
  const potentialFalsePositiveCount = clampNonNegativeInt(input.potentialFalsePositiveCount);
  const estimatedAvoidedTokens = clampNonNegativeInt(input.estimatedAvoidedTokens);
  const totalMatches = matchedFailureCount + potentialFalsePositiveCount;

  const falsePositiveRate =
    totalMatches > 0 ? round4(potentialFalsePositiveCount / totalMatches) : null;

  let confidenceLevel: AssetShadowReplayConfidence;
  if (matchedFailureCount === 0) {
    confidenceLevel = 'insufficient';
  } else if (falsePositiveRate === null || falsePositiveRate <= 0.1) {
    confidenceLevel = 'high';
  } else if (falsePositiveRate <= 0.3) {
    confidenceLevel = 'medium';
  } else {
    confidenceLevel = 'noisy';
  }

  const tokenSuffix =
    estimatedAvoidedTokens >= 1_000
      ? `，预计省 ~${formatCompactTokens(estimatedAvoidedTokens)} tok`
      : '';

  let headline: string;
  if (matchedFailureCount === 0) {
    headline = `近 ${windowDays} 天历史回放：暂未匹配到直接报错命令，基于语义信号沉淀`;
  } else if (input.replayKind === 'skill_automation') {
    headline = `近 ${windowDays} 天历史回放：检测到同类手工流程重复执行 ${matchedFailureCount} 次，固化脚本后可一键替代${tokenSuffix}`;
  } else if (input.replayKind === 'delivery_contract') {
    headline = `近 ${windowDays} 天历史回放：已验证该仓 ${matchedFailureCount} 次核心校验执行，开启后将在改动源码后自动把关验收`;
  } else if (potentialFalsePositiveCount === 0) {
    headline = `近 ${windowDays} 天历史回放：可精准命中 ${matchedFailureCount} 次返工，潜在误伤 0 次${tokenSuffix}`;
  } else if (confidenceLevel === 'noisy') {
    const fpPct = Math.round((falsePositiveRate ?? 0) * 100);
    headline = `近 ${windowDays} 天历史回放：命中 ${matchedFailureCount} 次返工，但会触及 ${potentialFalsePositiveCount} 次正常操作（误伤风险 ${fpPct}%，建议先用确认模式或收窄条件）`;
  } else {
    headline = `近 ${windowDays} 天历史回放：命中 ${matchedFailureCount} 次返工，可能触及 ${potentialFalsePositiveCount} 次正常操作${tokenSuffix}`;
  }

  const samples = (input.sampleMatches ?? [])
    .map((s) => s.replace(/\s+/gu, ' ').trim())
    .filter((s) => s.length > 0)
    .map((s) => (s.length > 96 ? `${s.slice(0, 93)}...` : s));
  const dedupedSamples = Array.from(new Set(samples)).slice(0, 2);

  return {
    windowDays,
    scannedInvocations,
    matchedFailureCount,
    potentialFalsePositiveCount,
    falsePositiveRate,
    estimatedAvoidedTokens,
    confidenceLevel,
    headline,
    ...(dedupedSamples.length > 0 ? { sampleMatches: dedupedSamples } : {}),
  };
}
