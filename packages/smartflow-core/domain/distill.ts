/**
 * 领域模型 · 升级闸门判定与 L1 Rule / L2 Skill / L3 Hook 确定性路由决策树
 *
 * 核心原则：分层不由 LLM 自由决定，由确定性路由规则决定；
 * 默认从轻落盘（Rule），按证据升级（Skill / Hook）。
 */
import type { AssetLevel, AssetRecord, Signal, SignalType } from "./trace.js";

export interface UpgradeGateResult {
  passed: boolean;
  distinctSessions: number;
  totalCount: number;
  reason: string;
}

/**
 * 升级闸门检查：同一指纹跨会话 >= 2 次，或单会话复发 >= 2 次。
 */
export function evaluateUpgradeGate(signals: readonly Signal[]): UpgradeGateResult {
  const totalCount = signals.length;
  const distinctSessions = new Set(signals.map((s) => s.sessionId)).size;

  if (distinctSessions >= 2) {
    return {
      passed: true,
      distinctSessions,
      totalCount,
      reason: `Cross-session recurrence (${distinctSessions} sessions, ${totalCount} hits)`,
    };
  }
  if (totalCount >= 2) {
    return {
      passed: true,
      distinctSessions,
      totalCount,
      reason: `Intra-session recurrence (${totalCount} hits in 1 session)`,
    };
  }
  return {
    passed: false,
    distinctSessions,
    totalCount,
    reason: "Only 1 occurrence; stay in raw signal pool",
  };
}

const HIGH_RISK_REDLINE_PATTERNS: readonly RegExp[] = [
  /\bgit\s+push\s+(?:--force|-f)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\s+(?:\/(?:\s|$)|~\/?|\$HOME|\*|\.\.)/i,
  /\bdrop\s+(?:table|database)\b/i,
  /\btruncate\s+table\b/i,
  /\bchmod\s+777\b/i,
  /\b(?:prod|production)\b.*\.(?:env|ya?ml|json|conf)\b/i,
  /\bsudo\s+rm\b/i,
];

const MECHANICALLY_VERIFIABLE_PATTERNS: readonly RegExp[] = [
  /\b(git|rm|chmod|codesign|npm|pnpm|yarn|mvn|gradle|cargo|docker|kubectl|xcodebuild|swift|python|node)\b/i,
  /--?[a-zA-Z0-9_-]+/,
  /<PATH(?::\.[a-zA-Z0-9]+)?>/,
];

export function hitsHighRiskRedline(texts: readonly string[]): boolean {
  const joined = texts.join("\n");
  return HIGH_RISK_REDLINE_PATTERNS.some((re) => re.test(joined));
}

export function isMechanicallyVerifiable(
  signalType: SignalType,
  signals: readonly Signal[],
): boolean {
  if (signalType === "trap" || signalType === "workflow") return true;
  // Correction signal: check if llmVerdict explicitly marked verifiable_by_hook,
  // or if payload/userText references a concrete CLI command/flag/path pattern
  for (const s of signals) {
    if (s.llmVerdict && s.llmVerdict.verifiable_by_hook === true) return true;
    const text = JSON.stringify(s.payload);
    if (MECHANICALLY_VERIFIABLE_PATTERNS.some((re) => re.test(text))) {
      return true;
    }
  }
  return false;
}

export type RouteAction =
  | "pool"
  | "draft_l1"
  | "draft_l2"
  | "draft_l3"
  | "upgrade_to_l3"
  | "rewrite_l1";

export interface RouteDecision {
  gate: UpgradeGateResult;
  action: RouteAction;
  targetLevel: AssetLevel | null;
  violatedAssetId?: string;
  nextViolationCount?: number;
  reason: string;
}

function extractSignalTexts(signals: readonly Signal[]): string[] {
  const texts: string[] = [];
  for (const s of signals) {
    const p = s.payload as Record<string, unknown>;
    if (typeof p.userText === "string") texts.push(p.userText);
    const act1 = p.act1 as Record<string, unknown> | undefined;
    if (act1 && typeof act1.cmdSkeleton === "string") texts.push(act1.cmdSkeleton);
    else if (act1 && typeof act1.rawCommand === "string") texts.push(act1.rawCommand);
    if (Array.isArray(p.skeletons)) texts.push(p.skeletons.join(" "));
  }
  return texts;
}

/**
 * L1 / L2 / L3 确定性路由决策树（含 Active L1 Rule 违约升级逻辑）。
 */
export function routeSignalCandidate(params: {
  signalType: SignalType;
  signals: readonly Signal[];
  existingAsset?: AssetRecord | null;
}): RouteDecision {
  const { signalType, signals, existingAsset } = params;
  const gate = evaluateUpgradeGate(signals);

  if (!gate.passed) {
    return {
      gate,
      action: "pool",
      targetLevel: null,
      reason: gate.reason,
    };
  }

  // Already bound to an Active L1 Rule -> violated!
  if (
    existingAsset &&
    existingAsset.level === "L1_RULE" &&
    existingAsset.status === "active"
  ) {
    const nextViolationCount = existingAsset.violationCount + 1;
    if (isMechanicallyVerifiable(signalType, signals)) {
      return {
        gate,
        action: "upgrade_to_l3",
        targetLevel: "L3_HOOK",
        violatedAssetId: existingAsset.assetId,
        nextViolationCount,
        reason: `Active L1 Rule "${existingAsset.title}" violated (${nextViolationCount}x) & mechanically verifiable -> upgrade to L3 Hook`,
      };
    }
    return {
      gate,
      action: "rewrite_l1",
      targetLevel: "L1_RULE",
      violatedAssetId: existingAsset.assetId,
      nextViolationCount,
      reason: `Active L1 Rule "${existingAsset.title}" violated (${nextViolationCount}x) -> rewrite & tighten L1 Rule`,
    };
  }

  // New promotion candidate
  if (signalType === "workflow") {
    const stepCount = Number((signals[0]?.payload as Record<string, unknown>)?.stepCount ?? 0);
    if (stepCount >= 3) {
      return {
        gate,
        action: "draft_l2",
        targetLevel: "L2_SKILL",
        reason: `Workflow with ${stepCount} steps across ${gate.distinctSessions} sessions -> L2 Skill + script`,
      };
    }
  }

  // Trap or Correction -> check high-risk redline
  const texts = extractSignalTexts(signals);
  if (hitsHighRiskRedline(texts)) {
    return {
      gate,
      action: "draft_l3",
      targetLevel: "L3_HOOK",
      reason: `High-risk redline matched -> L3 Hook guard`,
    };
  }

  return {
    gate,
    action: "draft_l1",
    targetLevel: "L1_RULE",
    reason: `Default lightweight promotion (${gate.reason}) -> L1 Rule`,
  };
}
