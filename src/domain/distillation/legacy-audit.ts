import { isForbiddenBroadRegex } from './compilers.js';
import { buildExactCommandFingerprint } from './detectors.js';
import type {
  HistoricalCommandSample,
  LegacyActiveAssetInput,
  LegacyAssetAuditFinding,
  UpgradeMigrationNotice,
} from './types.js';

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const PARAM_PLACEHOLDER_RE = /(?:\$\d+|\$\{\d+[^}]*\}|\$@|\$\*|\{\{[A-Za-z0-9_.-]+\}\}|--[a-z0-9-]+=?\s*<)/u;
const HARDCODED_PATH_RE = /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/u;
const HARDCODED_BRANCH_OR_TICKET_RE = /(?:(?:feat|fix|hotfix|bugfix|release)\/[A-Za-z0-9._/-]+|\b(?:JIRA|TT|ISSUE|BUG)-\d+\b|\bPR#?\d+\b)/u;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function trySuggestNarrowPattern(
  asset: LegacyActiveAssetInput,
  historyCommands: readonly HistoricalCommandSample[],
): string | undefined {
  // 1. 先从规则正文里提取精确命令（如 `npm run deploy`、`git push --force`）
  const codeBlockCmds = [...asset.draftContent.matchAll(/`([^`\n]+)`/gu)].map((m) => m[1]!);
  for (const cmd of codeBlockCmds) {
    const fp = buildExactCommandFingerprint(cmd);
    if (!fp.isOverlyGeneric && fp.keyTokens.length >= 2) {
      const pat = `\\b${fp.keyTokens.map(escapeRegex).join('\\s+')}\\b`;
      if (!isForbiddenBroadRegex(pat).forbidden) {
        return pat;
      }
    }
  }

  // 2. 尝试从命中旧正则的失败历史命令里提炼精确边界
  if (asset.pattern) {
    try {
      const re = new RegExp(asset.pattern, 'i');
      for (const sample of historyCommands) {
        if (!sample.failed || !re.test(sample.command)) continue;
        const fp = buildExactCommandFingerprint(sample.command);
        if (!fp.isOverlyGeneric && fp.keyTokens.length >= 2) {
          const pat = `\\b${fp.keyTokens.map(escapeRegex).join('\\s+')}\\b`;
          if (!isForbiddenBroadRegex(pat).forbidden) {
            return pat;
          }
        }
      }
    } catch {
      // ignore invalid legacy regex
    }
  }

  return undefined;
}

/**
 * 版本升级“板控”只读复检：
 * - 纯只读产出复检提示，绝对不静默删除或修改任何用户已生效资产；
 * - 识别 4 类明确隐患：宽正则、高手动放行率误伤、写死路径/分支的 L2 脚本、长期休眠规则。
 */
export function auditLegacyActiveAssets(
  activeAssets: readonly LegacyActiveAssetInput[],
  historyCommands: readonly HistoricalCommandSample[],
  nowMs: number,
): readonly LegacyAssetAuditFinding[] {
  const findings: LegacyAssetAuditFinding[] = [];

  for (const asset of activeAssets) {
    if (asset.targetLayer === 'L3' && asset.pattern !== undefined) {
      const broadCheck = isForbiddenBroadRegex(asset.pattern);
      if (broadCheck.forbidden) {
        const suggestedNarrowPattern = trySuggestNarrowPattern(asset, historyCommands);
        findings.push({
          assetId: asset.assetId,
          title: asset.title,
          targetLayer: asset.targetLayer,
          severity: 'warn',
          code: 'overbroad_regex',
          reason: `既有 L3 规则正则「${asset.pattern}」过宽（${broadCheck.reason ?? '会误伤常规命令'}），建议收窄或卸载，当前仍为您完整保留`,
          suggestedAction: 'narrow',
          suggestedNarrowPattern,
        });
      }
    }

    const isConfirmAsset =
      asset.assetId.includes('-confirm-') ||
      asset.assetId.startsWith('skill-gate:');
    if (asset.targetLayer === 'L3' && !isConfirmAsset && asset.manualAllowCount >= 2) {
      const total = Math.max(asset.triggerCount, asset.manualAllowCount);
      const allowRate = total > 0 ? asset.manualAllowCount / total : 0;
      if (allowRate > 0.30) {
        const pct = Math.round(allowRate * 100);
        findings.push({
          assetId: asset.assetId,
          title: asset.title,
          targetLayer: asset.targetLayer,
          severity: 'warn',
          code: 'high_false_positive',
          reason: `既有 L3 规则累计被手动放行 ${asset.manualAllowCount} 次（手动放行率 ${pct}% > 30%），建议收窄规则条件以减少打扰`,
          suggestedAction: 'narrow',
        });
      }
    }

    if (asset.targetLayer === 'L2') {
      const hasParam = PARAM_PLACEHOLDER_RE.test(asset.draftContent);
      const hasHardcodedPath = HARDCODED_PATH_RE.test(asset.draftContent);
      const hasHardcodedRef = HARDCODED_BRANCH_OR_TICKET_RE.test(asset.draftContent);
      if (!hasParam && (hasHardcodedPath || hasHardcodedRef)) {
        findings.push({
          assetId: asset.assetId,
          title: asset.title,
          targetLayer: asset.targetLayer,
          severity: 'warn',
          code: 'hardcoded_l2_script',
          reason:
            '既有 L2 脚本正文中包含写死的本机目录（如 /Users/...）、特定单号或临时分支名，且未参数化（缺少 $1 等占位符），建议卸载或改造为参数化脚本',
          suggestedAction: 'uninstall',
        });
      }
    }

    if (nowMs - asset.createdAt >= FOURTEEN_DAYS_MS && asset.triggerCount === 0) {
      const days = Math.floor((nowMs - asset.createdAt) / 86_400_000);
      findings.push({
        assetId: asset.assetId,
        title: asset.title,
        targetLayer: asset.targetLayer,
        severity: 'info',
        code: 'dormant_rule',
        reason: `该规则已创建 ${days} 天且从未触发（0 次命中），如需保持规则库精简可选择卸载，也可保留观察`,
        suggestedAction: 'uninstall',
      });
    }
  }

  return findings;
}

export interface BuildMigrationNoticeInput {
  readonly previousEngineVersion?: number;
  readonly currentEngineVersion?: number;
  readonly preservedActiveAssetCount: number;
  readonly filteredLegacyCandidateCount: number;
}

/**
 * 仅当从旧版（< v2）升级且有旧待审候选被新标准自动收起时，生成一次性温和迁移横幅。
 */
export function buildUpgradeMigrationNotice(
  input: BuildMigrationNoticeInput,
): UpgradeMigrationNotice | undefined {
  const fromVersion = input.previousEngineVersion ?? 2;
  const toVersion = input.currentEngineVersion ?? 2;
  if (fromVersion >= 2 || input.filteredLegacyCandidateCount <= 0) {
    return undefined;
  }

  const preservedClause =
    input.preservedActiveAssetCount > 0
      ? `您原有的 ${input.preservedActiveAssetCount} 条已生效规则已全部原样保留`
      : '您已生效的规则与配置均已原样保留';

  return {
    fromEngineVersion: fromVersion,
    toEngineVersion: toVersion,
    preservedActiveAssetCount: input.preservedActiveAssetCount,
    filteredLegacyCandidateCount: input.filteredLegacyCandidateCount,
    message: `已升级至沉淀引擎 v${toVersion}：${preservedClause}；系统已按新标准自动收起 ${input.filteredLegacyCandidateCount} 条低可信待审候选，可随时在“已筛除记录”中查看原因或捞回。`,
  };
}
