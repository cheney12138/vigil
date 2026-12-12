import type {
  CompiledAtomDraft,
  HistoricalCommandSample,
  HonestShadowReplay,
} from './types.js';

const MAX_SAMPLES = 3;

/**
 * 绝对诚实的历史回放验真器：
 * - L3 `command_guard` 使用编译后的真实正则扫描历史命令，区分真实拦截事故与误伤正常命令；
 * - 扫不到就是 0，`verified: false`，严禁拿 `totalOccurrences` / `hitCount` 兜底，严禁按 8000 Token 虚报省量；
 * - 当 L3 误伤率 > 30% 且 `potentialFalsePositives >= 2` 时给出明确告警 `overBroadWarning` 并阻断自动启用。
 */
export function verifyWithHonestShadowReplay(
  draft: CompiledAtomDraft,
  historyCommands: readonly HistoricalCommandSample[],
  windowDays = 30,
): HonestShadowReplay {
  const effectiveWindowDays =
    Number.isFinite(windowDays) && windowDays > 0 ? Math.floor(windowDays) : 30;

  const scopedCommands =
    draft.scope === 'project' && draft.projectKey
      ? historyCommands.filter(
          (sample) => !sample.projectKey || sample.projectKey === draft.projectKey,
        )
      : historyCommands;

  const scannedCommands = scopedCommands.length;

  if (
    draft.targetLayer === 'L3' &&
    draft.policyRule?.kind === 'command_guard' &&
    draft.policyRule.pattern.trim().length > 0
  ) {
    let re: RegExp | undefined;
    try {
      re = new RegExp(draft.policyRule.pattern, 'i');
    } catch {
      re = undefined;
    }

    if (re) {
      let matchedPastIncidents = 0;
      let potentialFalsePositives = 0;
      const sampleHits: string[] = [];
      const sampleFalsePositives: string[] = [];

      for (const sample of scopedCommands) {
        if (!re.test(sample.command)) {
          continue;
        }
        if (sample.failed) {
          matchedPastIncidents += 1;
          if (sampleHits.length < MAX_SAMPLES) {
            sampleHits.push(sample.command);
          }
        } else {
          potentialFalsePositives += 1;
          if (sampleFalsePositives.length < MAX_SAMPLES) {
            sampleFalsePositives.push(sample.command);
          }
        }
      }

      const totalMatched = matchedPastIncidents + potentialFalsePositives;
      const falsePositiveRate =
        totalMatched > 0 ? potentialFalsePositives / totalMatched : null;
      const verified = matchedPastIncidents > 0;

      let overBroadWarning: string | undefined;
      if (potentialFalsePositives >= 2 && (falsePositiveRate ?? 0) > 0.30) {
        const pct = Math.round((falsePositiveRate ?? 0) * 100);
        overBroadWarning = `历史正常命令中有 ${potentialFalsePositives} 条会被误拦（误伤率 ${pct}%），不建议直接启用，请先收窄规则边界`;
      }

      const headline = overBroadWarning
        ? overBroadWarning
        : matchedPastIncidents > 0
          ? `过去 ${effectiveWindowDays} 天扫描 ${scannedCommands} 条历史命令，真实命中 ${matchedPastIncidents} 次同类失败/被拒记录（误伤 ${potentialFalsePositives} 次）`
          : `历史命令中暂未搜到同类记录（已扫描 ${scannedCommands} 条），启用后将进入观察期`;

      return {
        windowDays: effectiveWindowDays,
        scannedCommands,
        matchedPastIncidents,
        potentialFalsePositives,
        falsePositiveRate,
        sampleHits,
        sampleFalsePositives,
        verified,
        overBroadWarning,
        headline,
      };
    }
  }

  return {
    windowDays: effectiveWindowDays,
    scannedCommands,
    matchedPastIncidents: 0,
    potentialFalsePositives: 0,
    falsePositiveRate: null,
    sampleHits: [],
    sampleFalsePositives: [],
    verified: false,
    headline: `历史命令中暂未搜到同类记录（已扫描 ${scannedCommands} 条），启用后将进入观察期`,
  };
}
