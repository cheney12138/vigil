#!/usr/bin/env node
/**
 * SmartFlow CLI（Phase 1：sync / search / stats / mine / inspect）
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AuditHarnessEfficacy,
  auditTaskCost,
  BuildFeatureBrief,
  DistillInteractions,
  GetStats,
  ListInteractions,
  MineSignals,
  SearchTraces,
  SyncTraces,
  SynthesizeAssets,
  normalizeAdoptionAgent,
  type ActiveAssetTier,
  type AgentKind,
  type HarnessAdoptionAction,
  type HarnessAdoptionEvent,
  type HeuristicTag,
  type MinedCandidate,
  type TraceSource,
} from "@smartflow/core";
import {
  AntigravityTraceSource,
  ClaudeTraceSource,
  CodexTraceSource,
  CopilotTraceSource,
  DshTraceSource,
  FsExistingAssetsReader,
  OpenAiAnnotator,
  OpenAiSynthesizer,
  PREFERRED_SYNTHESIS_MODELS,
  PiTraceSource,
  SqliteTraceStore,
  WorkBuddyTraceSource,
  loadSmartFlowConfig,
  resolveDbPath,
  resolveLlmConfig,
  smartFlowHomeDir,
} from "@smartflow/adapters";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          next !== undefined &&
          !next.startsWith("--") &&
          key !== "all" &&
          key !== "ok" &&
          key !== "err" &&
          key !== "pool" &&
          key !== "json" &&
          key !== "rebuild" &&
          key !== "show-corrections" &&
          key !== "raw-errors" &&
          key !== "refresh" &&
          key !== "dry-run" &&
          key !== "save" &&
          key !== "summary" &&
          key !== "ab" &&
          key !== "disable" &&
          key !== "list" &&
          key !== "sync" &&
          key !== "no-prune" &&
          key !== "no-vacuum"
        ) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
    i++;
  }
  const command = positionals.shift() ?? "help";
  return { command, positionals, flags };
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtDate(ts: number): string {
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function truncate(s: string | undefined, max: number): string {
  if (!s) return "";
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function formatCandidateSummary(c: MinedCandidate): string {
  const p = c.sampleSignal.payload;
  if (c.signalType === "trap") {
    const act1 = p.act1 as Record<string, unknown> | undefined;
    const cmd = truncate(String(act1?.cmdSkeleton ?? act1?.rawCommand ?? ""), 70);
    const err = truncate(String(act1?.errorSnippet ?? ""), 80);
    return `${cmd}${err ? ` | err: ${err}` : ""}`;
  }
  if (c.signalType === "workflow") {
    const skeletons = Array.isArray(p.skeletons)
      ? (p.skeletons as string[]).map((s) => truncate(s, 36))
      : [];
    return skeletons.join(" -> ");
  }
  return truncate(String(p.userText ?? ""), 90);
}

function fmtDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function fmtPctCell(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function fmtTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "-";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`;
  return `${Math.round(tokens)} tok`;
}

function fmtPpDelta(delta: number | null): string {
  if (delta == null) return "N/A";
  const pp = delta * 100;
  return `${pp >= 0 ? "+" : ""}${pp.toFixed(1)}pp`;
}

function fmtRatioDelta(ratio: number | null): string {
  if (ratio == null) return "N/A";
  const pct = ratio * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef);
    w += isWide ? 2 : 1;
  }
  return w;
}

function padDisplay(s: string, width: number, align: "left" | "right" = "left"): string {
  const gap = Math.max(0, width - displayWidth(s));
  return align === "right" ? `${" ".repeat(gap)}${s}` : `${s}${" ".repeat(gap)}`;
}

const VALID_AGENTS = new Set<AgentKind>([
  "pi",
  "multica",
  "claude",
  "codex",
  "antigravity",
  "workbuddy",
  "dsh",
  "copilot",
]);
const VALID_ADOPTION_AGENTS = new Set([
  "pi",
  "claude",
  "codex",
  "workbuddy",
  "antigravity",
  "multica",
  "dsh",
  "copilot",
]);

export function createDefaultSources(): TraceSource[] {
  return [
    new PiTraceSource(),
    new ClaudeTraceSource(),
    new CodexTraceSource(),
    new AntigravityTraceSource(),
    new WorkBuddyTraceSource(),
    new DshTraceSource(),
    new CopilotTraceSource(),
  ];
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function printUsage(): void {
  console.log(`SmartFlow CLI (Phase 1)

Usage:
  sf sync [--days 30 | --all] [--agent pi|multica|claude|codex|antigravity|workbuddy|dsh|copilot] [--rebuild] [--db <path>]
  sf compact [--retain-days 45] [--no-prune] [--no-vacuum] [--json] [--db <path>]
  sf search "<query>" [--ok] [--err] [--agent pi|multica|claude|codex|antigravity|workbuddy|dsh|copilot] [--project <key>] [--limit 20] [--db <path>]
  sf stats [--days 30 | --all] [--raw-errors] [--db <path>]
  sf mine [--project <key>] [--top 15] [--pool] [--show-corrections] [--db <path>]
  sf inspect <signal_id> [--db <path>]
  sf interactions [--project <key>] [--days 30] [--tag <tag>] [--limit 25] [--summary] [--db <path>]
  sf distill [--project <key>] [--days 30] [--max-episodes 60] [--refresh] [--dry-run] [--db <path>]
  sf brief [--project <key>] [--feature <keyword>] [--days 14] [--max-episodes 60] [--out <file.md>] [--save] [--refresh] [--db <path>]
  sf synthesize [--days 30] [--max-episodes 240] [--out <file.md>] [--refresh] [--db <path>]
  sf harness-audit [--days 30 | --all] [--project <key>] [--agent <kind>] [--min-samples 5] [--ab] [--json] [--db <path>]
  sf harness-adopt [<agent>] [--disable] [--version v1] [--at <iso-or-ms>] [--note <text>] [--list] [--json] [--db <path>]
  sf cost-audit [--days 7] [--project <key>] [--top 10] [--sync] [--json] [--db <path>]
  sf inspect-ep <episode_id> [--db <path>]
`);
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgv(process.argv.slice(2));
  if (command === "help" || command === "--help" || flags.help) {
    printUsage();
    return;
  }

  const dbFlag =
    typeof flags.db === "string" && flags.db.trim()
      ? flags.db.trim()
      : process.env.SMARTFLOW_DB_PATH?.trim() ||
        process.env.AGENT_PULSE_SMARTFLOW_DB_PATH?.trim() ||
        undefined;
  const dbPath = resolveDbPath(dbFlag);
  const config = loadSmartFlowConfig();
  const isReadOnlyAudit =
    command === "harness-audit" || (command === "cost-audit" && !flags.sync);
  const store = isReadOnlyAudit
    ? dbPath === ":memory:" || !existsSync(dbPath)
      ? new SqliteTraceStore(":memory:")
      : new SqliteTraceStore(dbPath, { readOnly: true })
    : new SqliteTraceStore(dbPath);

  try {
    if (command === "sync") {
      const lookbackDays = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : config.sync.lookbackDays;
      const rebuild = Boolean(flags.rebuild);
      const agentFilter =
        typeof flags.agent === "string" ? flags.agent.trim() : undefined;

      const allSources = createDefaultSources();
      const sources = agentFilter
        ? allSources.filter(
            (s) =>
              s.agent === agentFilter ||
              (agentFilter === "multica" && s.agent === "pi") ||
              (agentFilter === "claude-code" && s.agent === "claude"),
          )
        : allSources;
      if (agentFilter && sources.length === 0) {
        console.error(
          `Unknown agent filter: ${agentFilter}. Expected one of: pi, multica, claude, codex, antigravity, workbuddy, dsh, copilot`,
        );
        process.exitCode = 1;
        return;
      }
      const uc = new SyncTraces(sources, store);
      const res = await uc.execute({ lookbackDays, rebuild });

      if (flags.json) {
        console.log(JSON.stringify({ dbPath, rebuild, ...res }, null, 2));
        return;
      }

      console.log(
        `Sync completed in ${res.durationMs}ms | DB: ${dbPath} | Window: ${
          res.lookbackDays == null ? "all" : `${res.lookbackDays}d`
        }${rebuild ? " | REBUILD" : ""}`,
      );
      for (const row of res.byAgent) {
        console.log(
          `  ${row.agent.padEnd(11)} files=${row.discoveredFiles} synced=${row.syncedFiles} skipped=${row.skippedFiles} +turns=${row.newTurns} +invocations=${row.newInvocations}${row.errors ? ` errors=${row.errors}` : ""}`,
        );
      }
      console.log(
        `  TOTAL    files=${res.totals.discoveredFiles} synced=${res.totals.syncedFiles} skipped=${res.totals.skippedFiles} +turns=${res.totals.newTurns} +invocations=${res.totals.newInvocations}`,
      );
      return;
    }

    if (command === "search") {
      const query = positionals.join(" ").trim();
      if (!query) {
        console.error('Error: missing search query. Example: sf search "codesign"');
        process.exitCode = 1;
        return;
      }
      const status = flags.ok ? "ok" : flags.err ? "err" : "all";
      const agent =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      const projectKey =
        typeof flags.project === "string" ? flags.project : undefined;
      const limit =
        typeof flags.limit === "string" ? Number(flags.limit) : 20;

      const uc = new SearchTraces(store);
      const hits = uc.execute({ query, status, agent, projectKey, limit });

      if (flags.json) {
        console.log(JSON.stringify(hits, null, 2));
        return;
      }

      console.log(`Found ${hits.length} hit(s) for "${query}":`);
      for (const h of hits) {
        const proj = h.projectKey ?? "-";
        const time = fmtDate(h.timestamp);
        if (h.kind === "invocation") {
          const st =
            h.isError === 1 ? "ERR" : h.isError === 0 ? "OK " : "UNK";
          const mainText =
            h.rawCommand || h.primaryTarget || h.cmdSkeleton || h.toolName;
          console.log(
            `  [${time}] [${h.agent}/${proj}] [${st}] ${h.toolName}: ${truncate(mainText, 110)}`,
          );
          if (h.errorSnippet) {
            console.log(`      err(${h.errorFingerprint ?? "?"}): ${truncate(h.errorSnippet, 100)}`);
          }
        } else {
          console.log(
            `  [${time}] [${h.agent}/${proj}] [${h.role}] ${truncate(h.textContent, 110)}`,
          );
        }
      }
      return;
    }

    if (command === "stats") {
      const days = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : config.sync.lookbackDays;
      const rawErrors = Boolean(flags["raw-errors"]);
      const uc = new GetStats(store);
      const report = uc.execute({ days, rawErrors });

      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      console.log(
        `SmartFlow Stats (${report.days == null ? "all time" : `last ${report.days}d`}) | DB: ${dbPath}`,
      );
      console.log(
        `Totals: sessions=${report.totals.sessions} turns=${report.totals.turns} invocations=${report.totals.invocations} errors=${report.totals.errors} burn=${fmtNum(report.totals.burnInput + report.totals.burnOutput)} (in=${fmtNum(report.totals.burnInput)}, out=${fmtNum(report.totals.burnOutput)}) cacheRead=${fmtNum(report.totals.cacheRead)}`,
      );
      if (report.agents.length > 0) {
        console.log("\nBy Agent:");
        for (const a of report.agents) {
          const burn = a.burnInput + a.burnOutput;
          console.log(
            `  ${a.agent.padEnd(11)} sessions=${String(a.sessions).padStart(4)} turns=${String(a.turns).padStart(6)} tools=${String(a.invocations).padStart(6)} err=${String(a.errors).padStart(4)} burn=${fmtNum(burn).padStart(7)} cacheRead=${fmtNum(a.cacheRead).padStart(8)}`,
          );
        }
      }
      if (report.topProjects.length > 0) {
        console.log("\nTop Projects:");
        for (const p of report.topProjects) {
          console.log(
            `  ${p.projectKey.padEnd(24)} sessions=${String(p.sessions).padStart(4)} tools=${String(p.invocations).padStart(6)} burn=${fmtNum(p.burnTokens).padStart(7)}`,
          );
        }
      }
      if (report.topTools.length > 0) {
        console.log("\nTop Tools:");
        for (const t of report.topTools) {
          console.log(
            `  ${t.toolName.padEnd(14)} (${t.actionKind.padEnd(11)}) calls=${String(t.calls).padStart(6)} err=${String(t.errors).padStart(4)}`,
          );
        }
      }
      if (report.topErrors.length > 0 || report.suppressedErrorGroups > 0) {
        const note =
          !report.rawErrors && report.suppressedErrorGroups > 0
            ? ` (filtered ${report.suppressedErrorGroups} transient agent-slip groups / ${report.suppressedErrorHits} hits; use --raw-errors to show all)`
            : "";
        console.log(`\nTop Error Fingerprints${note}:`);
        for (const e of report.topErrors) {
          const skel = truncate(e.sampleSkeleton, 45);
          const target = skel ? `[${e.toolName}] ${skel}` : `[${e.toolName}]`;
          console.log(
            `  ${e.errorFingerprint} (${e.count}x) ${target} -> ${truncate(e.sampleSnippet, 60)}`,
          );
        }
      }
      return;
    }

    if (command === "mine") {
      const projectKey =
        typeof flags.project === "string" ? flags.project : undefined;
      const top = typeof flags.top === "string" ? Number(flags.top) : 15;
      const includePool = Boolean(flags.pool);
      const showCorrections = Boolean(flags["show-corrections"]);
      const uc = new MineSignals(store);
      const res = uc.execute({ projectKey, top, includePool, showCorrections });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      console.log(
        `Mine completed in ${res.durationMs}ms | scanned ${res.scannedSessions} sessions | raw signals: trap=${res.discovered.trap}, workflow=${res.discovered.workflow}, correction=${res.discovered.correction}`,
      );
      console.log(
        `Routed candidates: ${res.allRoutedCount} (pooled singletons: ${res.pooledCount})\n`,
      );

      if (res.candidates.length === 0) {
        console.log("No candidates passed the upgrade gate yet.");
      } else {
        const byLevel: Record<string, MinedCandidate[]> = {
          L3_HOOK: [],
          L2_SKILL: [],
          L1_RULE: [],
          POOL: [],
        };
        for (const c of res.candidates) {
          const key = c.decision.targetLevel ?? "POOL";
          (byLevel[key] ??= []).push(c);
        }

        for (const level of ["L3_HOOK", "L2_SKILL", "L1_RULE", "POOL"]) {
          const list = byLevel[level];
          if (!list || list.length === 0) continue;
          console.log(`=== ${level} (${list.length}) ===`);
          for (const c of list) {
            const proj = c.projectKey ?? "global";
            console.log(
              `  [${c.signalType.toUpperCase().padEnd(10)}] ${c.representativeSignalId} | proj=${proj} | hits=${c.occurrenceCount} (${c.distinctSessionCount} sessions) | conf=${c.avgConfidence.toFixed(2)}`,
            );
            console.log(`    summary: ${formatCandidateSummary(c)}`);
            console.log(`    route:   ${c.decision.action} — ${c.decision.reason}`);
          }
          console.log("");
        }
      }

      if (showCorrections && res.correctionSamples.length > 0) {
        console.log(`=== STAGE-1 CORRECTION SAMPLES (${res.correctionSamples.length}) ===`);
        for (const s of res.correctionSamples) {
          const p = s.payload as Record<string, unknown>;
          const kw = Array.isArray(p.matchedKeywords) ? p.matchedKeywords.join(",") : "";
          const rw = Boolean(p.isRework);
          const files = Array.isArray(p.reworkedFiles) ? p.reworkedFiles.join(", ") : "";
          console.log(
            `  ${s.signalId} | proj=${s.projectKey ?? "global"} | conf=${s.confidence.toFixed(2)} | rework=${rw}${kw ? ` | kw=[${kw}]` : ""}${files ? ` | files=[${truncate(files, 50)}]` : ""}`,
          );
          console.log(`    text: ${truncate(String(p.userText ?? ""), 110)}`);
        }
        console.log("");
      }
      return;
    }

    if (command === "inspect") {
      const signalId = positionals[0];
      if (!signalId) {
        console.error("Error: missing <signal_id>. Example: sf inspect trap:abc123");
        process.exitCode = 1;
        return;
      }
      const uc = new MineSignals(store);
      const bundle = uc.inspect(signalId);
      if (!bundle) {
        console.error(`Signal not found: ${signalId}`);
        process.exitCode = 1;
        return;
      }

      if (flags.json) {
        console.log(JSON.stringify(bundle, null, 2));
        return;
      }

      const sig = bundle.signal;
      console.log(`=== EvidenceBundle: ${sig.signalId} ===`);
      console.log(
        `Type: ${sig.signalType} | Fingerprint: ${sig.fingerprint} | Project: ${sig.projectKey ?? "global"} | Confidence: ${sig.confidence.toFixed(2)}`,
      );
      console.log(
        `Recurrence: ${bundle.occurrenceCount} hit(s) across ${bundle.distinctSessionCount} distinct session(s)`,
      );
      if (bundle.session) {
        console.log(
          `Session: ${bundle.session.sessionId} (${bundle.session.agent}) | cwd=${bundle.session.cwd ?? "-"} | title=${bundle.session.title ?? "-"}`,
        );
      }
      console.log(`Detected: ${fmtDate(sig.detectedAt)}`);
      console.log("\nPayload:");
      console.log(JSON.stringify(sig.payload, null, 2));

      if (bundle.invocations.length > 0) {
        console.log(`\nTool Invocations (${bundle.invocations.length}):`);
        for (const inv of bundle.invocations) {
          const st =
            inv.isError === 1 ? "ERR" : inv.isError === 0 ? "OK " : "UNK";
          console.log(
            `  [${fmtDate(inv.timestamp)}] #${inv.seq} [${st}] ${inv.toolName} (${inv.actionKind}) id=${inv.invocationId}`,
          );
          if (inv.rawCommand) console.log(`    cmd:      ${inv.rawCommand}`);
          if (inv.cmdSkeleton) console.log(`    skeleton: ${inv.cmdSkeleton}`);
          if (inv.primaryTarget) console.log(`    target:   ${inv.primaryTarget}`);
          if (inv.errorSnippet) console.log(`    error:    ${inv.errorSnippet}`);
        }
      }

      if (bundle.turns.length > 0) {
        console.log(`\nContext Turns (${bundle.turns.length}):`);
        for (const t of bundle.turns) {
          console.log(
            `  [${fmtDate(t.timestamp)}] #${t.seq} [${t.role}] id=${t.turnId}`,
          );
          if (t.textContent) {
            console.log(`    ${truncate(t.textContent, 240)}`);
          }
        }
      }

      if (bundle.relatedSignals.length > 1) {
        console.log(`\nRelated Occurrences (${bundle.relatedSignals.length}):`);
        for (const rs of bundle.relatedSignals.slice(0, 10)) {
          console.log(
            `  - ${rs.signalId} | session=${rs.sessionId} | ${fmtDate(rs.detectedAt)}`,
          );
        }
      }
      return;
    }

    if (command === "interactions") {
      const projectKey =
        typeof flags.project === "string" ? flags.project : undefined;
      const days = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : config.sync.lookbackDays;
      const tag =
        typeof flags.tag === "string" ? (flags.tag as HeuristicTag) : undefined;
      const limit = typeof flags.limit === "string" ? Number(flags.limit) : 25;

      const uc = new ListInteractions(store);
      if (flags.summary) {
        const { durationMs, coverage } = uc.summarizeCoverage({ projectKey, days });
        if (flags.json) {
          console.log(JSON.stringify({ durationMs, coverage }, null, 2));
          return;
        }
        console.log(
          `Stage 0 Coverage (${days == null ? "all" : `last ${days}d`}) in ${durationMs}ms | sessions=${coverage.totalSessions} | candidateEpisodes=${coverage.totalEpisodes} | annotated=${coverage.totalAnnotated}\n`,
        );
        console.log(
          `  ${"Project".padEnd(24)} ${"Sess".padStart(4)} ${"Eps".padStart(5)} ${"Ann".padStart(4)} | ${"fric".padStart(4)} ${"bnd".padStart(4)} ${"sop".padStart(4)} ${"tool".padStart(4)} ${"dom".padStart(4)} ${"rwk".padStart(4)}`,
        );
        console.log(`  ${"-".repeat(78)}`);
        for (const p of coverage.projects) {
          const tc = p.tagCounts;
          console.log(
            `  ${truncate(p.projectKey, 24).padEnd(24)} ${String(p.sessionCount).padStart(4)} ${String(p.episodeCount).padStart(5)} ${String(p.annotatedCount).padStart(4)} | ${String(tc.friction).padStart(4)} ${String(tc.boundary_cue).padStart(4)} ${String(tc.sop_cue).padStart(4)} ${String(tc.tool_cue).padStart(4)} ${String(tc.domain_cue).padStart(4)} ${String(tc.rework).padStart(4)}`,
          );
        }
        return;
      }

      const res = uc.execute({ projectKey, days, tag, limit });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      console.log(
        `Stage 0 Interactions (${days == null ? "all" : `last ${days}d`}) in ${res.durationMs}ms | scanned ${res.scannedSessions} sessions | matched ${res.totalMatched} high-value episodes (showing top ${res.episodes.length})\n`,
      );
      for (const ep of res.episodes) {
        const proj = ep.projectKey ?? "unknown";
        const tags = ep.heuristicTags.join(",");
        console.log(
          `  [${fmtDate(ep.timestamp)}] [${ep.agent}/${proj}] [${tags}] score=${ep.priorityScore} id=${ep.episodeId}`,
        );
        console.log(`    user: ${truncate(ep.userText, 120)}`);
        const ctxParts: string[] = [];
        if (ep.prevContext.touchedFiles.length > 0) {
          ctxParts.push(
            `prevFiles=[${ep.prevContext.touchedFiles.slice(0, 3).map((f) => f.split("/").pop()).join(",")}]`,
          );
        }
        if (ep.prevContext.execCommands.length > 0) {
          ctxParts.push(`prevCmd="${truncate(ep.prevContext.execCommands[0], 50)}"`);
        }
        if (ep.nextResponse.reworkedFiles.length > 0) {
          ctxParts.push(
            `rework=[${ep.nextResponse.reworkedFiles.map((f) => f.split("/").pop()).join(",")}]`,
          );
        }
        ctxParts.push(
          `followup=${ep.nextResponse.followupTurnCount}t/${fmtNum(ep.nextResponse.followupBurnTokens)} burn`,
        );
        console.log(`    ctx:  ${ctxParts.join(" | ")}`);
      }
      return;
    }

    if (command === "distill") {
      const projectKey =
        typeof flags.project === "string" ? flags.project : undefined;
      const days = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : config.sync.lookbackDays;
      const maxEpisodes =
        typeof flags["max-episodes"] === "string"
          ? Number(flags["max-episodes"])
          : 60;
      const refresh = Boolean(flags.refresh);
      const dryRun = Boolean(flags["dry-run"]);

      const llmConfig = dryRun ? null : resolveLlmConfig();
      const annotator = llmConfig ? new OpenAiAnnotator({ config: llmConfig }) : undefined;
      const uc = new DistillInteractions(store, annotator);
      const res = await uc.execute({
        projectKey,
        days,
        maxEpisodes,
        refresh,
        dryRun,
      });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      console.log(
        `《人机交互澄清与可导出受控 Stage 报告》 (${days == null ? "all" : `过去 ${days} 天`}) | 耗时 ${res.durationMs}ms`,
      );
      console.log(
        `模型: ${res.modelId} | Prompt: ${res.promptVersion} | 扫描会话: ${res.scannedSessions} | 高价值候选池: ${res.totalCandidateEpisodes} | 本次送审: ${res.selectedEpisodes} (缓存命中 ${res.cacheHits}, 新增标注 ${res.newlyAnnotated}, 批次 ${res.batchesRun})`,
      );
      console.log(
        `聚类收敛: 保留 ${res.report.keptVerdicts} 条 -> ${res.report.clusters.length} 个主题簇 (过滤一次性需求/口水话 ${res.report.filteredOneOffOrChatter} 条, 低置信度 ${res.report.filteredLowConfidence} 条)\n`,
      );

      if (res.report.clusters.length === 0) {
        console.log("暂无满足聚类阈值的可导出规范/上下文簇。");
        return;
      }

      const tierTitles: Array<{ key: ActiveAssetTier; title: string }> = [
        { key: "feature_brief", title: "Tier 1 · 需求活手册 (feature_brief)" },
        { key: "repo_rule", title: "Tier 2 · 仓库长期规范 (repo_rule)" },
        { key: "global_stage", title: "Tier 3 · 个人通用 Stage (global_stage)" },
      ];

      for (const { key, title } of tierTitles) {
        const list = res.report.byTier[key];
        if (!list || list.length === 0) continue;
        console.log(`=== ${title} (${list.length}) ===`);
        for (const c of list) {
          const scopeBadge = c.featureKey
            ? `${c.scopeKey}/${c.featureKey}`
            : c.scopeKey;
          console.log(
            `  [${c.category}] [${scopeBadge}] ${c.humanSummary} (topic: ${c.canonicalTopic})`,
          );
          console.log(
            `    统计: ${c.hitCount} 次 (${c.distinctSessionCount} 会话) | 后续消耗: ${fmtNum(c.totalFollowupBurnTokens)} burn | 置信度: ${c.avgConfidence.toFixed(2)} | 建议导出: ${c.recommendedTarget}`,
          );
          if (c.draftContent) {
            console.log(`    草案: ${truncate(c.draftContent, 140)}`);
          }
          for (const ev of c.evidences.slice(0, 3)) {
            console.log(
              `    证据 [${ev.episodeId}] (${fmtDate(ev.timestamp)}): "${truncate(ev.userText, 110)}"`,
            );
          }
        }
        console.log("");
      }
      return;
    }

    if (command === "brief") {
      const projectKey =
        typeof flags.project === "string" ? flags.project : undefined;
      const feature =
        typeof flags.feature === "string" ? flags.feature : undefined;
      const days = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : 14;
      const maxEpisodes =
        typeof flags["max-episodes"] === "string"
          ? Number(flags["max-episodes"])
          : 60;
      const refresh = Boolean(flags.refresh);
      const dryRun = Boolean(flags["dry-run"]);
      const outFlag = typeof flags.out === "string" ? flags.out : undefined;
      const saveFlag = Boolean(flags.save);

      const llmConfig = dryRun ? null : resolveLlmConfig();
      const annotator = llmConfig ? new OpenAiAnnotator({ config: llmConfig }) : undefined;
      const uc = new BuildFeatureBrief(store, annotator);
      const { distill, brief } = await uc.execute({
        projectKey,
        feature,
        days,
        maxEpisodes,
        refresh,
        dryRun,
      });

      if (flags.json) {
        console.log(JSON.stringify({ distill, brief }, null, 2));
        return;
      }

      if (outFlag || saveFlag) {
        const now = new Date();
        const pad = (x: number) => String(x).padStart(2, "0");
        const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        const slugRaw = [projectKey, feature].filter(Boolean).join("-") || "all";
        const slug = slugRaw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "brief";
        const targetPath = outFlag ?? join(smartFlowHomeDir(), "briefs", `${slug}-${dateStr}.md`);
        mkdirSync(dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, brief.markdown, "utf-8");
        console.log(
          `Saved Feature Brief (${brief.briefClusterCount} feature items + ${brief.repoRedlineCount} repo redlines, model=${distill.modelId}, cache=${distill.cacheHits}/+${distill.newlyAnnotated}) -> ${targetPath}`,
        );
        return;
      }

      console.log(brief.markdown);
      return;
    }

    if (command === "synthesize") {
      const days = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : config.sync.lookbackDays;
      const maxEpisodes =
        typeof flags["max-episodes"] === "string"
          ? Number(flags["max-episodes"])
          : 240;
      const refresh = Boolean(flags.refresh);
      const outFlag = typeof flags.out === "string" ? flags.out : undefined;

      const llmConfig = resolveLlmConfig();
      const synthConfig = resolveLlmConfig({
        preferredModels: PREFERRED_SYNTHESIS_MODELS,
      }) ?? llmConfig;
      if (!llmConfig || !synthConfig) {
        console.error(
          "Error: No LLM config found. Set SMARTFLOW_LLM_* env vars, ~/.smartflow/config.json llm, or ~/.pi/agent/models.json.",
        );
        process.exitCode = 1;
        return;
      }

      const annotator = new OpenAiAnnotator({ config: llmConfig });
      const synthesizer = new OpenAiSynthesizer({ config: synthConfig });
      const assetsReader = new FsExistingAssetsReader();
      const uc = new SynthesizeAssets(store, annotator, synthesizer, assetsReader);

      const res = await uc.execute({ days, maxEpisodes, refresh });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      if (outFlag) {
        mkdirSync(dirname(outFlag), { recursive: true });
        writeFileSync(outFlag, res.markdown, "utf-8");
        console.log(
          `Synthesize completed in ${res.durationMs}ms | sampled=${res.distill.selectedEpisodes} (cache=${res.distill.cacheHits}/+${res.distill.newlyAnnotated}) | totalVerdicts=${res.allCachedVerdictCount} | existingSkills=${res.existingAssets.skills.length} | report -> ${outFlag}`,
        );
        return;
      }

      console.log(res.markdown);
      return;
    }

    if (command === "inspect-ep") {
      const episodeId = positionals[0];
      if (!episodeId) {
        console.error("Error: missing <episode_id>. Example: sf inspect-ep ep:abc123");
        process.exitCode = 1;
        return;
      }
      const uc = new ListInteractions(store);
      const res = uc.inspectEpisode(episodeId);
      if (!res) {
        console.error(`Episode not found: ${episodeId}`);
        process.exitCode = 1;
        return;
      }

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      const { episode: ep, verdict } = res;
      console.log(`=== InteractionEpisode: ${ep.episodeId} ===`);
      console.log(
        `Session: ${ep.sessionId} (${ep.agent}) | Project: ${ep.projectKey ?? "unknown"} | Time: ${fmtDate(ep.timestamp)} | Score: ${ep.priorityScore}`,
      );
      console.log(`Tags: ${ep.heuristicTags.join(", ") || "(none)"}`);
      console.log("\n[1] 上一轮 Agent 现场 (prevContext):");
      if (ep.prevContext.assistantSummary) {
        console.log(`  assistant: ${ep.prevContext.assistantSummary}`);
      }
      if (ep.prevContext.touchedFiles.length > 0) {
        console.log(`  touchedFiles: ${ep.prevContext.touchedFiles.join(", ")}`);
      }
      if (ep.prevContext.execCommands.length > 0) {
        console.log(`  execCommands: ${ep.prevContext.execCommands.join(" | ")}`);
      }
      console.log("\n[2] 人类原话 (userText):");
      console.log(`  ${ep.userText}`);
      console.log("\n[3] 后续响应与返工 (nextResponse):");
      console.log(
        `  followupTurns=${ep.nextResponse.followupTurnCount} | followupBurn=${ep.nextResponse.followupBurnTokens} | reworkedFiles=${ep.nextResponse.reworkedFiles.join(", ") || "(none)"}`,
      );
      if (verdict) {
        console.log("\n[4] 已缓存 LLM Verdict:");
        console.log(
          `  tier=${verdict.tier}${verdict.featureKey ? ` (${verdict.featureKey})` : ""} | category=${verdict.category} | scope=${verdict.scope} | topic=${verdict.canonicalTopic} | target=${verdict.exportTarget} | conf=${verdict.confidence.toFixed(2)} | model=${verdict.modelId} (${verdict.promptVersion})`,
        );
        console.log(`  humanSummary: ${verdict.humanSummary}`);
        if (verdict.draftContent) {
          console.log(`  draftContent: ${verdict.draftContent}`);
        }
      } else {
        console.log("\n[4] LLM Verdict: (未标注 / 未命中缓存)");
      }
      return;
    }

    if (command === "harness-audit") {
      const days = flags.all
        ? null
        : typeof flags.days === "string"
          ? Number(flags.days)
          : config.sync.lookbackDays;
      const projectKey =
        typeof flags.project === "string" ? flags.project : undefined;
      const agentRaw =
        typeof flags.agent === "string" ? normalizeAdoptionAgent(flags.agent) : undefined;
      if (agentRaw && !VALID_AGENTS.has(agentRaw as AgentKind)) {
        console.error(
          `Unknown agent filter: ${agentRaw}. Expected one of: pi, multica, claude, claude-code, codex, antigravity, workbuddy, dsh, copilot`,
        );
        process.exitCode = 1;
        return;
      }
      const agent = agentRaw as AgentKind | undefined;
      const minSamples =
        typeof flags["min-samples"] === "string"
          ? Number(flags["min-samples"])
          : 5;

      const includeAb = Boolean(flags.ab);

      const uc = new AuditHarnessEfficacy(store);
      const res = uc.execute({
        days,
        projectKey,
        agent,
        minSamples,
        includeAb,
      });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      const windowLabel = res.days == null ? "all time" : `last ${res.days}d`;
      const scopeParts = [windowLabel];
      if (res.projectKey) scopeParts.push(`project=${res.projectKey}`);
      if (res.agent) scopeParts.push(`agent=${res.agent}`);
      scopeParts.push(`minSamples=${res.minSamples}`);

      console.log(`=== Harness Efficacy & DAG Audit (${scopeParts.join(" | ")}) ===`);
      console.log(
        `Scanned: ${res.scannedSessions} sessions | ${res.totalEpisodes} episodes (mutating=${res.mutatingEpisodes}, read-only=${res.readOnlyEpisodes}) | Scale S=${res.scaleCounts.S} / M=${res.scaleCounts.M} / L=${res.scaleCounts.L} | ${res.durationMs}ms`,
      );

      console.log("\n--- 1. Agent × Scale Cohort Matrix ---");
      if (res.report.matrix.length === 0) {
        console.log("  (no mutating episodes in window)");
      } else {
        const cols: Array<{ label: string; width: number; align: "left" | "right" }> = [
          { label: "Agent", width: 12, align: "left" },
          { label: "Scale", width: 5, align: "left" },
          { label: "N", width: 4, align: "right" },
          { label: "Plan%", width: 5, align: "right" },
          { label: "Subagent%", width: 9, align: "right" },
          { label: "DAG可并行%", width: 10, align: "right" },
          { label: "中位加速比", width: 10, align: "right" },
          { label: "返工率", width: 6, align: "right" },
          { label: "纠偏率", width: 6, align: "right" },
          { label: "压缩率", width: 6, align: "right" },
          { label: "验真率", width: 6, align: "right" },
          { label: "单文件耗时", width: 10, align: "right" },
          { label: "单文件Token", width: 11, align: "right" },
        ];
        const header = cols.map((c) => padDisplay(c.label, c.width, c.align)).join(" | ");
        console.log(`  ${header}`);
        console.log(`  ${"-".repeat(displayWidth(header))}`);

        for (const row of res.report.matrix) {
          const m = row.metrics;
          const speedupStr =
            m.medianSpeedupOnParallelizable != null
              ? `${m.medianSpeedupOnParallelizable.toFixed(2)}x`
              : "-";
          const cells = [
            padDisplay(row.agent, 12, "left"),
            padDisplay(row.scale, 5, "left"),
            padDisplay(String(m.sampleCount), 4, "right"),
            padDisplay(fmtPctCell(m.planUsageRate), 5, "right"),
            padDisplay(fmtPctCell(m.subagentUsageRate), 9, "right"),
            padDisplay(fmtPctCell(m.parallelizableRate), 10, "right"),
            padDisplay(speedupStr, 10, "right"),
            padDisplay(fmtPctCell(m.reworkRate), 6, "right"),
            padDisplay(fmtPctCell(m.correctionRate), 6, "right"),
            padDisplay(fmtPctCell(m.compactionRate), 6, "right"),
            padDisplay(fmtPctCell(m.verifiedPassRate), 6, "right"),
            padDisplay(fmtDurationMs(m.medianDurationPerFileMs), 10, "right"),
            padDisplay(fmtTokens(m.medianTokensPerFile), 11, "right"),
          ];
          console.log(`  ${cells.join(" | ")}`);
        }
      }

      console.log("\n--- 2. Top Concrete Parallelizable Episodes ---");
      if (res.topParallelizableEpisodes.length === 0) {
        console.log("  (no parallelizable multi-component episodes found)");
      } else {
        for (const ep of res.topParallelizableEpisodes) {
          const proj = ep.projectKey ?? "unknown";
          const filesPreview = ep.uniqueMutatedFiles
            .slice(0, 5)
            .map((f) => f.split("/").pop() ?? f)
            .join(", ");
          const moreFiles =
            ep.uniqueMutatedFiles.length > 5
              ? ` (+${ep.uniqueMutatedFiles.length - 5})`
              : "";
          const savedPart =
            ep.estimatedSavedMs >= 5_000
              ? ` | 预计可省 ${fmtDurationMs(ep.estimatedSavedMs)}`
              : "";
          console.log(
            `  [${ep.agent}/${proj}] [${ep.scale}] ${ep.episodeId} | k=${ep.parallelComponentCount} | ${fmtDurationMs(ep.serialDurationMs)} -> ${fmtDurationMs(ep.criticalPathDurationMs)} (${ep.theoreticalSpeedup.toFixed(2)}x)${savedPart} | files=[${filesPreview}${moreFiles}]`,
          );
        }
      }

      console.log("\n--- 3. High-Confidence Objective Insights ---");
      if (res.report.insights.length === 0) {
        console.log("  样本不足 / 暂无显著瓶颈，保持静默");
      } else {
        for (const ins of res.report.insights) {
          console.log(`  [${ins.kind}] [${ins.scale}] ${ins.title}`);
          console.log(`    ${ins.summary}`);
          console.log(
            `    evidence: samples=${ins.evidence.sampleCount}${ins.evidence.parallelizableCount != null ? ` | parallelizable=${ins.evidence.parallelizableCount}` : ""}${ins.evidence.medianSpeedup != null ? ` | medianSpeedup=${ins.evidence.medianSpeedup.toFixed(2)}x` : ""}${ins.evidence.reworkRateDelta != null ? ` | reworkDelta=${(ins.evidence.reworkRateDelta * 100).toFixed(1)}pp` : ""} | episodes=[${ins.evidence.episodeIds.join(", ")}]`,
          );
        }
      }

      if (res.abReport) {
        console.log("\n--- 4. Adoption A/B Efficacy Tracking ---");
        if (res.abReport.evaluations.length === 0) {
          console.log(
            "  尚未记录任何增强包采纳事件，可通过 Vigil 设置页「连接与权限」开启效能增强包或运行 `npm run sf -- harness-adopt <agent>` 标记时间点。",
          );
        } else {
          for (const ev of res.abReport.evaluations) {
            const stateLabel = ev.isActive
              ? "活跃 (enabled)"
              : `已卸载 (disabled @ ${ev.disabledAt != null ? fmtDate(ev.disabledAt) : "-"})`;
            console.log(
              `  [${ev.agent}] ${stateLabel} | version=${ev.packVersion} | adoptedAt=${fmtDate(ev.adoptedAt)} | toggles=${ev.totalToggleCount} | status=${ev.status} | verdict=${ev.verdict}`,
            );
            console.log(
              `    M/L 样本进度: Before=${ev.mlDelta.before.sampleCount}/${ev.minSamples}, After=${ev.mlDelta.after.sampleCount}/${ev.minSamples}`,
            );
            const parallelPart =
              ev.compliance.parallelComplianceRate != null
                ? ` (并行遵循 ${fmtPctCell(ev.compliance.parallelComplianceRate)})`
                : "";
            console.log(
              `    遵循率 (After M/L, N=${ev.compliance.afterMLSampleCount}): Plan=${fmtPctCell(ev.compliance.planComplianceRate)} (${fmtPpDelta(ev.compliance.planDelta)}) | Subagent=${fmtPctCell(ev.compliance.subagentComplianceRate)} (${fmtPpDelta(ev.compliance.subagentDelta)}) | 综合=${fmtPctCell(ev.compliance.combinedComplianceRate)} | 可并行子集=${ev.compliance.parallelizableAfterMLCount}${parallelPart}`,
            );
            console.log(
              `    M/L 净收益分: ${ev.netBenefitScore != null ? ev.netBenefitScore.toFixed(4) : "N/A"} | 返工变化=${fmtPpDelta(ev.mlDelta.reworkRateDelta)} | 纠偏变化=${fmtPpDelta(ev.mlDelta.correctionRateDelta)} | 单文件耗时变化=${fmtRatioDelta(ev.mlDelta.durationPerFileDeltaRatio)}`,
            );
            console.log(
              `    S 桶变化 (Before=${ev.scaleDeltas.S.before.sampleCount}, After=${ev.scaleDeltas.S.after.sampleCount}): 中位耗时=${fmtRatioDelta(ev.scaleDeltas.S.medianDurationDeltaRatio)} | Plan=${fmtPpDelta(ev.scaleDeltas.S.planUsageDelta)} | Subagent=${fmtPpDelta(ev.scaleDeltas.S.subagentUsageDelta)}`,
            );
            for (const warn of ev.warnings) {
              console.log(`    ⚠ ${warn}`);
            }
            console.log(`    建议: ${ev.recommendation}`);
          }
        }
      }
      return;
    }

    if (command === "harness-adopt") {
      if (flags.list || positionals.length === 0) {
        const filterAgent =
          typeof flags.agent === "string" ? flags.agent : undefined;
        const events = store.listHarnessAdoptions({ agent: filterAgent });
        if (flags.json) {
          console.log(JSON.stringify(events, null, 2));
          return;
        }
        if (events.length === 0) {
          console.log(
            "No harness adoption events recorded. Use `sf harness-adopt <agent>` to record one.",
          );
          return;
        }
        console.log(`Harness Adoption Events (${events.length}):`);
        for (const ev of events) {
          console.log(
            `  [${fmtDate(ev.adoptedAt)}] ${ev.agent.padEnd(11)} ${ev.action.padEnd(8)} ver=${ev.packVersion} id=${ev.adoptionId}${ev.targetPath ? ` target=${ev.targetPath}` : ""}${ev.note ? ` note=${ev.note}` : ""}`,
          );
        }
        return;
      }

      const rawAgent = positionals[0]!;
      const agent = normalizeAdoptionAgent(rawAgent);
      if (!VALID_ADOPTION_AGENTS.has(agent)) {
        console.error(
          `Unknown adoption agent: ${rawAgent}. Expected one of: pi, claude, claude-code, codex, workbuddy, antigravity, multica, dsh, copilot`,
        );
        process.exitCode = 1;
        return;
      }

      let adoptedAt = Date.now();
      if (typeof flags.at === "string") {
        const rawAt = flags.at.trim();
        const parsed = /^\d+$/.test(rawAt) ? Number(rawAt) : Date.parse(rawAt);
        if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
          console.error(
            `Invalid --at timestamp: ${flags.at}. Expected epoch ms or ISO-8601 string.`,
          );
          process.exitCode = 1;
          return;
        }
        adoptedAt = parsed;
      }

      const action: HarnessAdoptionAction = flags.disable ? "disabled" : "enabled";
      const packVersion =
        typeof flags.version === "string" && flags.version.trim()
          ? flags.version.trim()
          : "v1";
      const note =
        typeof flags.note === "string" ? flags.note : "cli-manual";
      const targetPath =
        typeof flags.target === "string" ? flags.target : undefined;

      const event: HarnessAdoptionEvent = {
        adoptionId: `adopt:${agent}:${adoptedAt}:${action}:${randomUUID().slice(0, 8)}`,
        agent,
        packVersion,
        action,
        ...(targetPath ? { targetPath } : {}),
        adoptedAt,
        note,
      };
      store.recordHarnessAdoption(event);

      if (flags.json) {
        console.log(JSON.stringify(event, null, 2));
        return;
      }
      console.log(
        `Recorded harness adoption: id=${event.adoptionId} | agent=${event.agent} | action=${event.action} | version=${event.packVersion} | at=${fmtDate(event.adoptedAt)} (${event.adoptedAt})${event.note ? ` | note=${event.note}` : ""}`,
      );
      return;
    }

    if (command === "cost-audit") {
      const rawDays = typeof flags.days === "string" ? Number(flags.days) : 7;
      const days =
        Number.isFinite(rawDays) && rawDays > 0 ? Math.floor(rawDays) : 7;
      const projectKey =
        typeof flags.project === "string" && flags.project.trim()
          ? flags.project.trim()
          : undefined;
      const rawTop = typeof flags.top === "string" ? Number(flags.top) : 10;
      const maxTopTasks =
        Number.isFinite(rawTop) && rawTop > 0 ? Math.floor(rawTop) : 10;

      if (flags.sync) {
        const allSources = createDefaultSources();
        const syncUc = new SyncTraces(allSources, store);
        await syncUc.execute({ lookbackDays: days });
      }

      const report = auditTaskCost(store, {
        days,
        projectKey,
        maxTopTasks,
      });

      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      const { totals } = report;
      const totalBurn = totals.burnInput + totals.burnOutput;
      console.log(
        `=== 任务级耗能归因与病灶体检 (近 ${report.days} 天${projectKey ? ` | project=${projectKey}` : ""}) ===`,
      );
      console.log(
        `任务数: ${totals.taskCount} | 会话: ${totals.sessionCount} | 子代理派发: ${totals.subagentCallCount}`,
      );
      console.log(
        `真实消耗 (Burn): ${fmtNum(totalBurn)} (in=${fmtNum(totals.burnInput)}, out=${fmtNum(totals.burnOutput)}, 其中子代理=${fmtNum(totals.subagentBurnTokens)})`,
      );
      console.log(
        `缓存口径 (Cache): read=${fmtNum(totals.cacheRead)} | write=${fmtNum(totals.cacheWrite)}`,
      );
      console.log(
        `估算浪费: ${fmtNum(totals.estimatedWastedBurnTokens)} burn (${(totals.wasteRatio * 100).toFixed(1)}%)${totals.costUsd != null ? ` | 费用=$${totals.costUsd.toFixed(4)}` : ""}`,
      );

      if (report.byAgent.length > 0) {
        console.log("\n--- 1. 按 Agent 汇总 ---");
        for (const row of report.byAgent) {
          const burn = row.burnInput + row.burnOutput;
          console.log(
            `  ${row.agent.padEnd(11)} tasks=${String(row.taskCount).padStart(4)} subagents=${String(row.subagentCallCount).padStart(3)} burn=${fmtNum(burn).padStart(7)} cacheRead=${fmtNum(row.cacheRead).padStart(8)} waste=${fmtNum(row.estimatedWastedBurnTokens).padStart(7)}`,
          );
        }
      }

      console.log("\n--- 2. 行为启发卡 (Top 4) ---");
      const topInsights = report.behaviorInsights.slice(0, 4);
      if (topInsights.length === 0) {
        console.log("  (当前窗口内暂无明显高耗病灶，保持静默)");
      } else {
        for (const ins of topInsights) {
          console.log(
            `  [${ins.severity.toUpperCase()}] ${ins.title} | 影响任务=${ins.affectedTaskCount} | 预计可省=${fmtNum(ins.estimatedSaveableBurnTokens)} burn`,
          );
          console.log(`    证据: ${ins.evidence}`);
          console.log(
            `    建议: ${ins.suggestion}${ins.recommendedPlaybookId ? ` [playbook=${ins.recommendedPlaybookId}]` : ""}`,
          );
        }
      }

      console.log(`\n--- 3. Top ${maxTopTasks} 高耗任务 ---`);
      if (report.topTasks.length === 0) {
        console.log("  (当前窗口内无任务记录)");
      } else {
        for (const t of report.topTasks) {
          const tBurn = t.totalBurnInput + t.totalBurnOutput;
          const proj = t.projectKey ?? "-";
          const subSummary =
            t.subagents.length > 0
              ? `${t.subagents.length}个 (${fmtNum(t.subagentBurnTokens)} burn${t.failedSubagentCount > 0 ? `, 失败=${t.failedSubagentCount}` : ""})`
              : "0";
          console.log(
            `  [${t.agent}/${proj}] [${t.scale}] ${truncate(t.intentTitle, 52)} (${fmtDate(t.startedAt)})`,
          );
          console.log(
            `    burn=${fmtNum(tBurn)} (in=${fmtNum(t.totalBurnInput)}, out=${fmtNum(t.totalBurnOutput)}) | cacheRead=${fmtNum(t.totalCacheRead)} | 子代理=${subSummary} | 浪费=${fmtNum(t.estimatedWastedBurnTokens)} (${(t.wasteRatio * 100).toFixed(0)}%) | 耗时=${fmtDurationMs(t.durationMs)}`,
          );
          if (t.findings.length > 0) {
            console.log(
              `    病灶: ${t.findings.map((f) => `${f.kind}(${f.severity}): ${f.title}`).join(" | ")}`,
            );
          }
        }
      }
      return;
    }

    if (command === "compact") {
      let retainDays = 45;
      if (typeof flags["retain-days"] === "string") {
        const parsed = Number(flags["retain-days"]);
        if (!Number.isFinite(parsed)) {
          console.error(`Invalid --retain-days: ${flags["retain-days"]}`);
          process.exitCode = 1;
          return;
        }
        retainDays = parsed;
      }
      const prune = !flags["no-prune"];
      const vacuum = !flags["no-vacuum"];

      const res = store.compactStorage({ retainDays, prune, vacuum });

      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      const pct =
        res.beforeBytes > 0
          ? ((res.savedBytes / res.beforeBytes) * 100).toFixed(1)
          : "0.0";
      console.log(`SmartFlow Compact | DB: ${dbPath}`);
      console.log(
        `  Size: ${fmtBytes(res.beforeBytes)} -> ${fmtBytes(res.afterBytes)} (saved ${fmtBytes(res.savedBytes)}, -${pct}%) | vacuumed=${res.vacuumed}`,
      );
      console.log(
        `  FTS5 migrated=${res.migratedFts} | dedupedExecArgs=${res.dedupedExecArgs} | trimmedMutateArgs=${res.trimmedMutateArgs} | trimmedTurns=${res.trimmedTurns}`,
      );
      console.log(
        `  Pruned: sessions=${res.prunedSessions}, turns=${res.prunedTurns}, invocations=${res.prunedInvocations}, rawSignals=${res.prunedSignals}`,
      );
      return;
    }

    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
