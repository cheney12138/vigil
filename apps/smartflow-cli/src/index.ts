#!/usr/bin/env node
/**
 * SmartFlow CLI（Phase 1：sync / search / stats / mine / inspect）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BuildFeatureBrief,
  DistillInteractions,
  GetStats,
  ListInteractions,
  MineSignals,
  SearchTraces,
  SyncTraces,
  SynthesizeAssets,
  type ActiveAssetTier,
  type AgentKind,
  type HeuristicTag,
  type MinedCandidate,
} from "@smartflow/core";
import {
  AntigravityTraceSource,
  ClaudeTraceSource,
  CodexTraceSource,
  FsExistingAssetsReader,
  OpenAiAnnotator,
  OpenAiSynthesizer,
  PREFERRED_SYNTHESIS_MODELS,
  PiTraceSource,
  SqliteTraceStore,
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
          key !== "summary"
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

function printUsage(): void {
  console.log(`SmartFlow CLI (Phase 1)

Usage:
  sf sync [--days 30 | --all] [--agent pi|multica|claude|codex|antigravity] [--rebuild] [--db <path>]
  sf search "<query>" [--ok] [--err] [--agent pi|multica|claude|codex|antigravity] [--project <key>] [--limit 20] [--db <path>]
  sf stats [--days 30 | --all] [--raw-errors] [--db <path>]
  sf mine [--project <key>] [--top 15] [--pool] [--show-corrections] [--db <path>]
  sf inspect <signal_id> [--db <path>]
  sf interactions [--project <key>] [--days 30] [--tag <tag>] [--limit 25] [--summary] [--db <path>]
  sf distill [--project <key>] [--days 30] [--max-episodes 60] [--refresh] [--dry-run] [--db <path>]
  sf brief [--project <key>] [--feature <keyword>] [--days 14] [--max-episodes 60] [--out <file.md>] [--save] [--refresh] [--db <path>]
  sf synthesize [--days 30] [--max-episodes 240] [--out <file.md>] [--refresh] [--db <path>]
  sf inspect-ep <episode_id> [--db <path>]
`);
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgv(process.argv.slice(2));
  if (command === "help" || command === "--help" || flags.help) {
    printUsage();
    return;
  }

  const dbFlag = typeof flags.db === "string" ? flags.db : undefined;
  const dbPath = resolveDbPath(dbFlag);
  const config = loadSmartFlowConfig();
  const store = new SqliteTraceStore(dbPath);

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

      const allSources = [
        new PiTraceSource(),
        new ClaudeTraceSource(),
        new CodexTraceSource(),
        new AntigravityTraceSource(),
      ];
      const sources = agentFilter
        ? allSources.filter(
            (s) =>
              s.agent === agentFilter ||
              (agentFilter === "multica" && s.agent === "pi"),
          )
        : allSources;
      if (agentFilter && sources.length === 0) {
        console.error(
          `Unknown agent filter: ${agentFilter}. Expected one of: pi, multica, claude, codex, antigravity`,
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
