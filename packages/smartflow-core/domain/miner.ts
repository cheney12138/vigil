/**
 * 领域模型 · 三大确定性挖掘器（Trap / Workflow / Correction Stage 1）
 *
 * 100% 纯函数、零 IO、确定性可单测。
 */
import { sha1Hex } from "./hash.js";
import {
  commandPrefix,
  isExplorationOnlyCommand,
  isTransientAgentSlip,
  isUnnamedInlineScript,
  toCommandSkeleton,
} from "./normalizer.js";
import type { Signal, ToolInvocation, TraceSession, TraceTurn } from "./trace.js";

export { isExplorationOnlyCommand, isUnnamedInlineScript };

export interface SessionInvocationsInput {
  session: TraceSession;
  invocations: readonly ToolInvocation[];
}

export interface SessionFullInput {
  session: TraceSession;
  turns: readonly TraceTurn[];
  invocations: readonly ToolInvocation[];
}

const TRAP_TIME_WINDOW_MS = 15 * 60_000;
const TRAP_SEQ_WINDOW = 12;

const normalizeWs = (s: string | undefined): string =>
  (s ?? "").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------------------
// 挖掘器 1：捡坑机（Trap State Machine —— 三幕剧）
// ---------------------------------------------------------------------------

interface PendingTrap {
  act1: ToolInvocation;
  skeleton: string;
  prefix: string;
  hasFileMutate: boolean;
  changedCmdRetry: boolean;
  act2Ids: string[];
}

const USER_REJECTION_RE =
  /the user doesn't want to proceed|tool use was rejected|permission for this action was denied|interrupted by user|user rejected|cancelled by user/i;

const INLINE_SYNTAX_ERROR_RE =
  /file\s+"<(?:stdin|string)>".*\b(?:syntaxerror|nameerror|indentationerror|jsondecodeerror)\b/is;

export function mineSessionTraps(
  session: TraceSession,
  invocations: readonly ToolInvocation[],
): Signal[] {
  const sorted = [...invocations].sort((a, b) => a.seq - b.seq);
  const pending: PendingTrap[] = [];
  const signals: Signal[] = [];

  for (const inv of sorted) {
    // Expire out-of-window pending traps
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (
        inv.timestamp - p.act1.timestamp > TRAP_TIME_WINDOW_MS ||
        inv.seq - p.act1.seq > TRAP_SEQ_WINDOW
      ) {
        pending.splice(i, 1);
      }
    }

    // Act 2: file_mutate updates all open pending traps
    if (inv.actionKind === "file_mutate") {
      for (const p of pending) {
        p.hasFileMutate = true;
        p.act2Ids.push(inv.invocationId);
      }
      continue;
    }

    if (inv.actionKind !== "exec") continue;
    const rawCmd = inv.rawCommand ?? "";
    if (isTransientAgentSlip(inv.toolName, rawCmd, inv.errorSnippet, inv.actionKind)) continue;
    if (
      inv.isError === 1 &&
      inv.errorSnippet &&
      (USER_REJECTION_RE.test(inv.errorSnippet) ||
        INLINE_SYNTAX_ERROR_RE.test(inv.errorSnippet))
    ) {
      continue;
    }

    const skel = inv.cmdSkeleton ?? toCommandSkeleton(rawCmd);
    const pref = commandPrefix(skel);

    if (inv.isError === 1 && inv.errorFingerprint) {
      // Check if an existing pending trap shares prefix and changed args
      const existing = pending.find(
        (p) => p.prefix && p.prefix === pref,
      );
      if (existing) {
        if (normalizeWs(inv.rawCommand) !== normalizeWs(existing.act1.rawCommand)) {
          existing.changedCmdRetry = true;
          existing.act2Ids.push(inv.invocationId);
        } else {
          // Same command retried and failed again; keep window fresh from latest failure
          existing.act1 = inv;
          existing.skeleton = skel;
        }
      } else {
        pending.push({
          act1: inv,
          skeleton: skel,
          prefix: pref,
          hasFileMutate: false,
          changedCmdRetry: false,
          act2Ids: [],
        });
      }
      continue;
    }

    // Act 3: success exec closing matching pending trap
    if (inv.isError === 0 && skel) {
      for (let i = pending.length - 1; i >= 0; i--) {
        const p = pending[i];
        const sameCmd =
          skel === p.skeleton || (p.prefix !== "" && pref === p.prefix);
        if (!sameCmd) continue;

        const cmdChangedOnRetry =
          normalizeWs(inv.rawCommand) !== normalizeWs(p.act1.rawCommand);
        const hasIntervention =
          p.hasFileMutate || p.changedCmdRetry || cmdChangedOnRetry;

        // Remove closed trap regardless of whether intervention occurred
        pending.splice(i, 1);

        // Filter out transient retries (neither file edit nor command arg change)
        if (!hasIntervention) continue;

        const fp = p.act1.errorFingerprint!;
        const evidenceIds = [
          p.act1.invocationId,
          ...p.act2Ids,
          inv.invocationId,
        ];
        const sigId = `trap:${sha1Hex(`${session.sessionId}|${fp}|${p.act1.invocationId}|${inv.invocationId}`).slice(0, 12)}`;

        signals.push({
          signalId: sigId,
          signalType: "trap",
          projectKey: session.projectKey ?? null,
          fingerprint: fp,
          sessionId: session.sessionId,
          detectedAt: inv.timestamp,
          confidence: p.hasFileMutate ? 0.95 : 0.9,
          evidenceIds,
          payload: {
            cmdPrefix: p.prefix,
            act1: {
              invocationId: p.act1.invocationId,
              rawCommand: p.act1.rawCommand,
              cmdSkeleton: p.skeleton,
              errorSnippet: p.act1.errorSnippet,
              timestamp: p.act1.timestamp,
            },
            act2Count: p.act2Ids.length,
            hasFileMutate: p.hasFileMutate,
            cmdChanged: p.changedCmdRetry || cmdChangedOnRetry,
            act3: {
              invocationId: inv.invocationId,
              rawCommand: inv.rawCommand,
              cmdSkeleton: skel,
              timestamp: inv.timestamp,
            },
            deltaMs: inv.timestamp - p.act1.timestamp,
            deltaSeq: inv.seq - p.act1.seq,
          },
          status: "raw",
        });
      }
    }
  }

  return signals;
}

export function mineTraps(inputs: readonly SessionInvocationsInput[]): Signal[] {
  const out: Signal[] = [];
  for (const { session, invocations } of inputs) {
    out.push(...mineSessionTraps(session, invocations));
  }
  return out.sort((a, b) => b.detectedAt - a.detectedAt);
}

// ---------------------------------------------------------------------------
// 挖掘器 2：捡流程机（Workflow Sequence Miner）
// ---------------------------------------------------------------------------

const SHELL_KEYWORDS = new Set([
  "do",
  "done",
  "then",
  "fi",
  "else",
  "elif",
  "esac",
  "for",
  "while",
  "until",
  "if",
  "in",
  "case",
  "select",
  "function",
]);

const VALID_CMD_HEAD_RE = /^[A-Za-z0-9_./~-]+$/;
const COMPOUND_SHELL_RE = /\b(?:for\s+[A-Za-z_][A-Za-z0-9_]*\s+in|while\s+|until\s+|if\s+|case\s+[\s\S]*?\bin)\b/;

/** 校验工作流原子步骤的命令头是否合法（拒绝含 : < > { } 及 shell 关键字的伪命令） */
export function isValidWorkflowStep(cmd: string): boolean {
  const tokens = cmd.trim().split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  if (idx >= tokens.length) return false;
  const rawHead = tokens[idx];
  const baseHead = rawHead.split("/").pop() ?? rawHead;
  if (!VALID_CMD_HEAD_RE.test(rawHead)) return false;
  if (SHELL_KEYWORDS.has(baseHead.toLowerCase())) return false;
  return true;
}

/**
 * 工作流专用拆分器：仅按顶层 `&&` 拆分（绝不按 `;` 拆分，避免 CSS/循环体被拆碎）。
 * 若包含 for/while/if/heredoc/多行脚本体，则整段视为单一逻辑动作不拆分。
 */
export function splitWorkflowSteps(rawCmd: string): string[] {
  const nonCommentLines = rawCmd
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !l.trimStart().startsWith("#"));
  if (nonCommentLines.length === 0) return [];

  const joined = nonCommentLines.join("\n").trim();
  const hasHeredoc = /<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.test(joined);
  const hasCompound = COMPOUND_SHELL_RE.test(joined);
  // Multi-line script that isn't simply `\` or `&&` line continuations
  const isMultilineScript =
    nonCommentLines.length > 1 &&
    nonCommentLines.some(
      (l, i) =>
        i < nonCommentLines.length - 1 &&
        !l.trimEnd().endsWith("\\") &&
        !l.trimEnd().endsWith("&&"),
    );

  if (hasHeredoc || hasCompound || isMultilineScript) {
    return [joined];
  }

  const singleLine = joined.replace(/\\\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
  const out: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (let i = 0; i < singleLine.length; i++) {
    const ch = singleLine[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && i + 1 < singleLine.length) {
        buf += singleLine[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (singleLine.slice(i, i + 2) === "&&") {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      i++;
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

const UNSAFE_GIT_WORKFLOW_RE =
  /(?:^|\s|\/)git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--(?:git-dir|work-tree)(?:=\S+|\s+\S+)|--[a-z-]+(?:=\S+)?))*\s+(?:add|commit|push|reset|rebase|checkout\s+-b|switch\s+-c|clean|tag|merge|cherry-pick)\b/iu;

const DESTRUCTIVE_RM_RF_RE =
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive|-r\s+-f|-f\s+-r)\b/iu;

const RM_SAFE_TMP_ONLY_RE =
  /^rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive|-r\s+-f|-f\s+-r)(?:\s+\/tmp\/[^\s;&|]+)+\s*$/iu;

const DESTRUCTIVE_SYS_CMD_RE =
  /\b(?:sudo|mkfs(?:\.[a-z0-9_]+)?|dd\b[^\n]*\bif=|kill\s+(?:-9|-KILL|-s\s*(?:9|KILL))|pkill\s+(?:-9|-KILL|-s\s*(?:9|KILL)))\b/iu;

const EXTERNAL_RELEASE_SIDE_EFFECT_RE =
  /\b(?:mcak\s+release|(?:npm|pnpm|yarn)\s+publish|gh\s+release\s+create|docker\s+push|kubectl(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:apply|delete)|terraform\s+(?:apply|destroy)|helm\s+(?:upgrade|install))\b/iu;

const EPHEMERAL_SCRIPT_STEP_RE =
  /\/tmp\/|\/var\/folders\/|<<|\bpython3?\s+-c\b|\bnode\s+-e\b/iu;

/**
 * 判断工作流原子步骤是否属于副作用、高危写操作、外部发版或一次性临时脚本。
 * 命中后应作为 Episode 断层屏障，避免将前后无关步骤错误拼接。
 */
export function isSideEffectOrUnsafeWorkflowStep(
  rawCommand: string,
  skeleton: string,
): boolean {
  const raw = rawCommand.trim();
  const skel = skeleton.trim();
  const candidates = [raw, skel].filter(Boolean);
  if (candidates.length === 0) return false;

  for (const cmd of candidates) {
    if (UNSAFE_GIT_WORKFLOW_RE.test(cmd)) return true;
    if (DESTRUCTIVE_SYS_CMD_RE.test(cmd)) return true;
    if (EXTERNAL_RELEASE_SIDE_EFFECT_RE.test(cmd)) return true;
    if (EPHEMERAL_SCRIPT_STEP_RE.test(cmd)) return true;
  }

  if (
    DESTRUCTIVE_RM_RF_RE.test(raw) &&
    (!RM_SAFE_TMP_ONLY_RE.test(raw) || raw.includes(".."))
  ) {
    return true;
  }
  if (!raw && DESTRUCTIVE_RM_RF_RE.test(skel)) {
    return true;
  }

  return false;
}

const READ_ONLY_QUERY_RE =
  /^(?:multica\s+issue\s+(?:get|list|metadata|comment\s+list)\b|gh\s+(?:issue|pr)\s+(?:view|list|status|checks)\b|kubectl\s+(?:get|describe|logs)\b|pi\s+models\b)/i;

function isReadOnlyQueryStep(skeleton: string, rawCommand: string): boolean {
  if (isExplorationOnlyCommand(rawCommand)) return true;
  if (READ_ONLY_QUERY_RE.test(skeleton)) return true;
  if (/^curl\b/i.test(skeleton)) {
    const mutatingCurl = /\s(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|-d\b|--data\b|-F\b|-o\b|-O\b)|>/i;
    if (!mutatingCurl.test(rawCommand)) return true;
  }
  return false;
}

function isSubsequence(shorter: readonly string[], longer: readonly string[]): boolean {
  let i = 0;
  for (let j = 0; j < longer.length && i < shorter.length; j++) {
    if (shorter[i] === longer[j]) i++;
  }
  return i === shorter.length;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter++;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

const EPISODE_GAP_MS = 10 * 60_000;

interface EpisodeStep {
  skeleton: string;
  rawCommand: string;
  invocationId: string;
  timestamp: number;
}

interface OccurrenceRecord {
  sessionId: string;
  projectKey: string | null;
  steps: EpisodeStep[];
  lastTs: number;
}

export interface WorkflowMinerOptions {
  minSteps?: number; // default 2
  maxSteps?: number; // default 6
  minDistinctSessions?: number; // default 2
}

/**
 * 跨会话多步流程挖掘：清洗纯探查命令与副作用断层 -> 10min 窗口切分 Episode -> 提取 2~6 步频繁序列。
 */
export function mineWorkflows(
  inputs: readonly SessionInvocationsInput[],
  options: WorkflowMinerOptions = {},
): Signal[] {
  const minSteps = options.minSteps ?? 2;
  const maxSteps = options.maxSteps ?? 6;
  const minDistinctSessions = options.minDistinctSessions ?? 2;

  // Group inputs by projectKey (or "__global__" if null/undefined)
  const byProject = new Map<string, SessionInvocationsInput[]>();
  for (const item of inputs) {
    const key = item.session.projectKey ?? "__global__";
    const arr = byProject.get(key) ?? [];
    arr.push(item);
    byProject.set(key, arr);
  }

  const allSignals: Signal[] = [];

  for (const [projKey, groupInputs] of byProject) {
    const patternMap = new Map<
      string,
      { skeletons: string[]; occurrences: OccurrenceRecord[] }
    >();

    for (const { session, invocations } of groupInputs) {
      const sorted = [...invocations]
        .filter((inv) => inv.actionKind === "exec" && inv.isError === 0)
        .sort((a, b) => a.seq - b.seq);

      // 1 & 2. Split top-level && chains, filter exploration-only, break episodes on side-effect/unsafe barriers,
      // validate command head, dedup adjacent prefixes, and segment by 10-minute gaps
      const episodes: EpisodeStep[][] = [];
      let cur: EpisodeStep[] = [];
      const flushEpisode = () => {
        if (cur.length >= minSteps) episodes.push(cur);
        cur = [];
      };

      for (const inv of sorted) {
        const raw = inv.rawCommand ?? "";
        if (!raw) continue;
        const atomicParts = splitWorkflowSteps(raw);
        for (const part of atomicParts) {
          if (!part) continue;
          if (isExplorationOnlyCommand(part)) continue;
          const skel = toCommandSkeleton(part);
          if (isSideEffectOrUnsafeWorkflowStep(part, skel)) {
            flushEpisode();
            continue;
          }
          if (!isValidWorkflowStep(part) || !skel) continue;
          const pref = commandPrefix(skel);
          if (!pref || /^[A-Za-z_][A-Za-z0-9_]*=<VAL>$/.test(skel)) continue;
          if (cur.length > 0 && inv.timestamp - cur[cur.length - 1].timestamp > EPISODE_GAP_MS) {
            flushEpisode();
          }
          if (
            cur.length > 0 &&
            (cur[cur.length - 1].skeleton === skel ||
              commandPrefix(cur[cur.length - 1].skeleton) === pref)
          ) {
            continue;
          }
          cur.push({
            skeleton: skel,
            rawCommand: part,
            invocationId: inv.invocationId,
            timestamp: inv.timestamp,
          });
        }
      }
      flushEpisode();

      // 3. Extract contiguous subsequences (len minSteps..maxSteps), requiring at least 1 non-read-only step
      const seenInSession = new Set<string>();
      for (const ep of episodes) {
        const addCandidate = (steps: EpisodeStep[]) => {
          const skeletons = steps.map((s) => s.skeleton);
          if (new Set(skeletons).size < 2) return;
          if (steps.every((s) => isReadOnlyQueryStep(s.skeleton, s.rawCommand))) return;
          const hash = sha1Hex(skeletons.join(" -> ")).slice(0, 16);
          if (seenInSession.has(hash)) return;
          seenInSession.add(hash);

          const entry = patternMap.get(hash) ?? { skeletons, occurrences: [] };
          entry.occurrences.push({
            sessionId: session.sessionId,
            projectKey: session.projectKey ?? null,
            steps,
            lastTs: steps[steps.length - 1].timestamp,
          });
          patternMap.set(hash, entry);
        };

        for (let i = 0; i < ep.length; i++) {
          for (let len = minSteps; len <= maxSteps && i + len <= ep.length; len++) {
            addCandidate(ep.slice(i, i + len));
          }
        }
      }
    }

    // Filter patterns meeting distinct session threshold, sort by composite score (steps * sessions)
    const frequent = [...patternMap.entries()]
      .map(([hash, data]) => {
        const distinctSessions = new Set(data.occurrences.map((o) => o.sessionId));
        const prefixSet = new Set(data.skeletons.map((s) => commandPrefix(s)));
        return {
          hash,
          ...data,
          sessionCount: distinctSessions.size,
          distinctSessions,
          prefixSet,
          score: data.skeletons.length * distinctSessions.size,
        };
      })
      .filter((p) => p.sessionCount >= minDistinctSessions)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.skeletons.length - a.skeletons.length ||
          b.sessionCount - a.sessionCount,
      );

    // Strict overlap / maximal pruning (Jaccard >= 0.6 or subsequence within same project)
    const kept: typeof frequent = [];
    for (const p of frequent) {
      const overlaps = kept.some((k) => {
        if (
          isSubsequence(p.skeletons, k.skeletons) ||
          isSubsequence(k.skeletons, p.skeletons)
        ) {
          return true;
        }
        return jaccardSimilarity(p.prefixSet, k.prefixSet) >= 0.6;
      });
      if (overlaps) continue;
      kept.push(p);
    }

    for (const pat of kept) {
      // Summarize raw command variations per step
      const stepSamples = pat.skeletons.map((skel, idx) => {
        const rawSamples = pat.occurrences.map((o) => o.steps[idx].rawCommand);
        const uniqueRaw = [...new Set(rawSamples)];
        return {
          step: idx + 1,
          skeleton: skel,
          samples: uniqueRaw.slice(0, 5),
          hasVariableArgs: uniqueRaw.length > 1,
        };
      });

      const projectKey = projKey === "__global__" ? null : projKey;

      // Emit one signal per occurrence (or aggregate with distinct sessionId) so UpgradeGate sees distinct sessions
      for (const occ of pat.occurrences) {
        allSignals.push({
          signalId: `wf:${sha1Hex(`${pat.hash}|${occ.sessionId}`).slice(0, 12)}`,
          signalType: "workflow",
          projectKey,
          fingerprint: pat.hash,
          sessionId: occ.sessionId,
          detectedAt: occ.lastTs,
          confidence: Math.min(1, 0.7 + 0.1 * pat.sessionCount),
          evidenceIds: occ.steps.map((s) => s.invocationId),
          payload: {
            workflowHash: pat.hash,
            stepCount: pat.skeletons.length,
            skeletons: pat.skeletons,
            stepSamples,
            distinctSessionCount: pat.sessionCount,
          },
          status: "raw",
        });
      }
    }
  }

  return allSignals.sort((a, b) => b.detectedAt - a.detectedAt);
}

// ---------------------------------------------------------------------------
// 挖掘器 3：捡纠偏机（Correction Stage 1 —— 零成本确定性粗筛）
// ---------------------------------------------------------------------------

const CN_CORRECTION_WORDS = [
  "不对",
  "不要",
  "别用",
  "别这样",
  "改成",
  "改为",
  "一律",
  "必须",
  "说过",
  "还是",
  "又",
  "错了",
  "不是",
  "禁止",
  "切忌",
  "记住",
  "别再",
];

const EN_CORRECTION_RE =
  /\b(instead|don't|do not|never|always|must|stop using|not that|wrong|told you|avoid|prefer)\b/i;

const SYSTEM_PREFIX_RE =
  /^(?:<|you (?:are|'re|\u2019re)\b|system:|\[(?:your previous response|system|assistant|tool|error)\b)/i;

function matchCorrectionKeywords(text: string): string[] {
  const matched: string[] = [];
  for (const w of CN_CORRECTION_WORDS) {
    if (text.includes(w)) matched.push(w);
  }
  const enMatch = EN_CORRECTION_RE.exec(text);
  if (enMatch) matched.push(enMatch[1].toLowerCase());
  return matched;
}

function normalizeCorrectionFingerprint(text: string): string {
  const norm = text
    .toLowerCase()
    .replace(/[`"'*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return `corr:${sha1Hex(norm).slice(0, 12)}`;
}

export function mineSessionCorrections(
  session: TraceSession,
  turns: readonly TraceTurn[],
  invocations: readonly ToolInvocation[],
): Signal[] {
  const sortedTurns = [...turns].sort((a, b) => a.seq - b.seq);
  const invByTurn = new Map<string, ToolInvocation[]>();
  for (const inv of invocations) {
    const arr = invByTurn.get(inv.turnId) ?? [];
    arr.push(inv);
    invByTurn.set(inv.turnId, arr);
  }

  const signals: Signal[] = [];

  for (let i = 1; i < sortedTurns.length; i++) {
    const prev = sortedTurns[i - 1];
    const cur = sortedTurns[i];

    // Must be user turn right after an assistant turn
    if (prev.role !== "assistant" || cur.role !== "user") continue;

    const text = (cur.textContent ?? "").trim();
    if (text.length < 4 || text.length > 220) continue;
    if (SYSTEM_PREFIX_RE.test(text) || text.startsWith("/")) continue;

    // Collect mutated files in the assistant turns immediately before and after this user turn
    const prevMutatedFiles = new Set(
      (invByTurn.get(prev.turnId) ?? [])
        .filter((inv) => inv.actionKind === "file_mutate" && inv.primaryTarget)
        .map((inv) => inv.primaryTarget!),
    );

    const nextAssistantInvs: ToolInvocation[] = [];
    for (let j = i + 1; j < sortedTurns.length; j++) {
      if (sortedTurns[j].role === "user") break;
      if (sortedTurns[j].role === "assistant") {
        nextAssistantInvs.push(...(invByTurn.get(sortedTurns[j].turnId) ?? []));
      }
    }

    const reworkedInvs = nextAssistantInvs.filter(
      (inv) =>
        inv.actionKind === "file_mutate" &&
        inv.primaryTarget &&
        prevMutatedFiles.has(inv.primaryTarget),
    );

    const matchedKeywords = matchCorrectionKeywords(text);
    const isRework = reworkedInvs.length > 0;

    if (matchedKeywords.length === 0 && !isRework) continue;

    // Prioritize higher confidence if both keyword + rework or prev had tool calls
    const prevInvs = invByTurn.get(prev.turnId) ?? [];
    const confidence = isRework && matchedKeywords.length > 0
      ? 0.9
      : isRework
        ? 0.8
        : prevInvs.length > 0
          ? 0.65
          : 0.5;

    const evidenceIds = [
      prev.turnId,
      cur.turnId,
      ...reworkedInvs.map((inv) => inv.invocationId),
    ];

    signals.push({
      signalId: `corr:${sha1Hex(`${session.sessionId}|${cur.turnId}`).slice(0, 12)}`,
      signalType: "correction",
      projectKey: session.projectKey ?? null,
      fingerprint: normalizeCorrectionFingerprint(text),
      sessionId: session.sessionId,
      detectedAt: cur.timestamp,
      confidence,
      evidenceIds,
      payload: {
        userText: text,
        matchedKeywords,
        isRework,
        reworkedFiles: [...new Set(reworkedInvs.map((inv) => inv.primaryTarget!))],
        prevTools: prevInvs.map((inv) => inv.toolName),
      },
      status: "raw",
    });
  }

  return signals;
}

export function mineCorrections(inputs: readonly SessionFullInput[]): Signal[] {
  const out: Signal[] = [];
  for (const { session, turns, invocations } of inputs) {
    out.push(...mineSessionCorrections(session, turns, invocations));
  }
  return out.sort((a, b) => b.detectedAt - a.detectedAt);
}
