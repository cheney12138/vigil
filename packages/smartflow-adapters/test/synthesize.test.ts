import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  emptyTokenAmount,
  SynthesizeAssets,
  type AssetSynthesizer,
  type LlmAnnotator,
} from "@smartflow/core";
import {
  FsExistingAssetsReader,
  loadExistingAssetsSnapshot,
  parseSkillFrontmatter,
} from "../storage/existing-assets.js";
import { OpenAiSynthesizer, parseSynthesisJson } from "../llm/openai-synthesizer.js";
import { SqliteTraceStore } from "../storage/sqlite-store.js";

test("parseSkillFrontmatter & loadExistingAssetsSnapshot: reads AGENTS.md, CLAUDE.md, skills, and project rules", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-assets-"));
  try {
    const piDir = join(dir, ".pi", "agent");
    const claudeDir = join(dir, ".claude");
    const skill1 = join(piDir, "skills", "oil-ui");
    const backupSkill = join(piDir, "skills", "_backup-old");
    const projRoot = join(dir, "repos", "honour");

    mkdirSync(skill1, { recursive: true });
    mkdirSync(backupSkill, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(join(projRoot, ".git"), { recursive: true });

    writeFileSync(join(piDir, "AGENTS.md"), "# Global Rules\nUse git worktree.\n");
    writeFileSync(join(claudeDir, "CLAUDE.md"), "# Claude Global\nAlways verify.\n");
    writeFileSync(
      join(skill1, "SKILL.md"),
      `---\nname: oil-ui\ndescription: "UI redesign workflow"\n---\n# Oil UI\n`,
    );
    writeFileSync(
      join(backupSkill, "SKILL.md"),
      `---\nname: backup\ndescription: "Should be skipped"\n---\n`,
    );
    writeFileSync(join(projRoot, "AGENTS.md"), "# Honour Rules\nNo snake_case.\n");

    const parsed = parseSkillFrontmatter(
      `---\nname: my-skill\ndescription: |\n  Multi line\n  description text\n---\n`,
      "fallback",
    );
    assert.equal(parsed.name, "my-skill");
    assert.equal(parsed.description, "Multi line description text");

    const snap = loadExistingAssetsSnapshot(
      [{ projectKey: "honour", cwd: projRoot }],
      { piAgentDir: piDir, claudeDir },
    );
    assert.match(snap.globalAgentsMd ?? "", /Use git worktree/);
    assert.match(snap.globalClaudeMd ?? "", /Always verify/);
    assert.equal(snap.skills.length, 1);
    assert.equal(snap.skills[0].name, "oil-ui");
    assert.equal(snap.projectRules.length, 1);
    assert.equal(snap.projectRules[0].projectKey, "honour");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseSynthesisJson: parses fenced JSON into 3-tier incremental structure", () => {
  const raw = [
    "```json",
    JSON.stringify({
      tier1_feature_briefs: [
        {
          feature_key: "secure-refund",
          project_key: "honour",
          title: "代支付安心退改对齐手册",
          decisions_resolved: ["以最新拍板为准：走 security_and_refund"],
          markdown: "## 红线\n- 禁止修改老安心退改",
          evidence_ids: ["ep:111"],
        },
      ],
      tier2_repo_gaps: [
        {
          project_key: "honour",
          title: "util 禁建静态内部类",
          category: "boundary",
          rule_draft: "CommonOrderTripUtil 中不得建静态内部类。",
          reason: "项目 AGENTS.md 尚未覆盖",
          evidence_ids: ["ep:222"],
        },
      ],
      tier3_already_covered: [
        { topic: "身份三层降级", covered_by: "AGENTS.md / data-fetch-script-design", evidence_ids: ["ep:333"] },
      ],
      tier3_global_rule_patches: [
        {
          title: "并行新需求用 git worktree",
          section: "协作流程",
          patch_markdown: "- 并行开发新需求使用 git worktree 隔离。",
          evidence_ids: ["ep:444"],
        },
      ],
      tier3_skill_blueprints: [
        {
          name: "branch-pr-guard",
          purpose: "防止提交错分支",
          trigger: "准备 git commit / push 前",
          steps: ["检查当前分支", "对照需求 PR 分支"],
          evidence_ids: ["ep:555"],
        },
      ],
      tier3_hook_candidates: [
        {
          title: "禁止直改 main 分支",
          hook_point: "PreToolUse",
          condition: "git commit on main/master",
          action: "block and prompt feature branch",
          evidence_ids: ["ep:666"],
        },
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseSynthesisJson(raw, "glm-5.3-flash", 1_700_000_000_000);
  assert.equal(parsed.tier1FeatureBriefs.length, 1);
  assert.equal(parsed.tier2RepoGaps[0].category, "boundary");
  assert.equal(parsed.tier3AlreadyCovered[0].coveredBy, "AGENTS.md / data-fetch-script-design");
  assert.equal(parsed.tier3GlobalRulePatches.length, 1);
  assert.equal(parsed.tier3SkillBlueprints[0].name, "branch-pr-guard");
  assert.equal(parsed.tier3HookCandidates[0].hookPoint, "PreToolUse");
});

test("SynthesizeAssets usecase: orchestrates balanced sampling, existing assets, and markdown report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-synth-"));
  const store = new SqliteTraceStore(":memory:");
  try {
    const piDir = join(dir, ".pi", "agent");
    mkdirSync(join(piDir, "skills", "oil-ui"), { recursive: true });
    writeFileSync(join(piDir, "AGENTS.md"), "# Global\nExisting rule.\n");
    writeFileSync(join(piDir, "skills", "oil-ui", "SKILL.md"), "---\nname: oil-ui\ndescription: UI\n---\n");

    const t0 = 1_700_000_000_000;
    store.commitFileBatch(
      { filePath: "/tmp/s1.jsonl", agent: "pi", fileSize: 100, mtimeMs: t0, byteOffset: 100, lastSyncedAt: t0 },
      {
        session: { sessionId: "pi:s1", agent: "pi", filePath: "/tmp/s1.jsonl", projectKey: "honour", startedAt: t0, lastActiveAt: t0 + 2000 },
        turns: [
          { turnId: "pi:s1:a0", sessionId: "pi:s1", seq: 0, role: "assistant", timestamp: t0, textContent: "done", tokens: emptyTokenAmount() },
          { turnId: "pi:s1:u1", sessionId: "pi:s1", seq: 1, role: "user", timestamp: t0 + 1000, textContent: "不要直接改 Thrift 生成的 java", tokens: emptyTokenAmount() },
        ],
        invocations: [],
        pendingResults: [],
        newByteOffset: 100,
      },
    );

    const mockAnnotator: LlmAnnotator = {
      modelId: "mock-flash",
      async annotateBatch(input) {
        return input.episodes.map((ep) => ({
          episodeId: ep.episodeId,
          sessionId: ep.sessionId,
          projectKey: ep.projectKey,
          userTurnId: ep.userTurnId,
          promptVersion: input.promptVersion,
          modelId: "mock-flash",
          tier: "repo_rule",
          category: "boundary",
          scope: "project",
          canonicalTopic: "no-edit-thrift",
          humanSummary: "禁止直接修改 Thrift 生成的 Java",
          exportTarget: "L1_RULE",
          draftContent: "禁止手改 Thrift 生成文件。",
          confidence: 0.95,
          evidence: {
            userText: ep.userText,
            prevContext: ep.prevContext,
            followupBurnTokens: 0,
            followupTurnCount: 0,
            reworkedFiles: [],
            heuristicTags: ep.heuristicTags,
            timestamp: ep.timestamp,
          },
          createdAt: t0,
        }));
      },
    };

    const mockSynthesizer: AssetSynthesizer = {
      modelId: "mock-synth",
      async synthesize() {
        return {
          modelId: "mock-synth",
          generatedAt: t0,
          tier1FeatureBriefs: [],
          tier2RepoGaps: [
            {
              projectKey: "honour",
              title: "禁止手改 Thrift 生成文件",
              category: "boundary",
              ruleDraft: "禁止直接改 Thrift 生成文件",
              reason: "缺失",
              evidenceIds: ["ep:1"],
            },
          ],
          tier3AlreadyCovered: [],
          tier3GlobalRulePatches: [],
          tier3SkillBlueprints: [],
          tier3HookCandidates: [],
        };
      },
    };

    const uc = new SynthesizeAssets(
      store,
      mockAnnotator,
      mockSynthesizer,
      new FsExistingAssetsReader({ piAgentDir: piDir, claudeDir: join(dir, ".claude") }),
    );

    const res = await uc.execute({ days: null, maxEpisodes: 10, now: t0 + 5000 });
    assert.equal(res.allCachedVerdictCount, 1);
    assert.equal(res.existingAssets.skills.length, 1);
    assert.match(res.markdown, /禁止手改 Thrift 生成文件/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenAiSynthesizer.synthesize: dispatches parallel per-tier calls and merges results", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ content?: string }>;
    };
    const sys = body.messages?.[0]?.content ?? "";
    let json: unknown = {};
    if (sys.includes("tier1_feature_briefs")) {
      json = {
        tier1_feature_briefs: [
          { feature_key: "f1", project_key: "p1", title: "F1", decisions_resolved: [], markdown: "md1", evidence_ids: ["ep:1"] },
        ],
      };
    } else if (sys.includes("tier2_repo_gaps")) {
      json = {
        tier2_repo_gaps: [
          { project_key: "p1", title: "R1", category: "boundary", rule_draft: "rule", reason: "gap", evidence_ids: ["ep:2"] },
        ],
      };
    } else {
      json = {
        tier3_already_covered: [{ topic: "T", covered_by: "AGENTS.md", evidence_ids: ["ep:3"] }],
        tier3_global_rule_patches: [],
        tier3_skill_blueprints: [],
        tier3_hook_candidates: [],
      };
    }
    return new Response(
      JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(json) } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const synth = new OpenAiSynthesizer({
      config: { baseUrl: "https://mock.example/v1", apiKey: "k", model: "mock-synth", source: "env" },
    });
    const baseEv = {
      userText: "u",
      prevContext: { assistantSummary: "", touchedFiles: [], execCommands: [] },
      followupBurnTokens: 0,
      followupTurnCount: 0,
      reworkedFiles: [],
      heuristicTags: [] as const,
      timestamp: 1_700_000_000_000,
    };
    const res = await synth.synthesize({
      existingAssets: { skills: [], projectRules: [] },
      verdicts: [
        {
          episodeId: "ep:1", sessionId: "s1", projectKey: "p1", userTurnId: "t1",
          promptVersion: "v0.3.0", modelId: "m", tier: "feature_brief", featureKey: "f1",
          category: "domain_context", scope: "project", canonicalTopic: "t1",
          humanSummary: "s1", exportTarget: "L1_RULE", draftContent: "d1", confidence: 0.9,
          evidence: { ...baseEv, heuristicTags: [] }, createdAt: 1,
        },
        {
          episodeId: "ep:2", sessionId: "s1", projectKey: "p1", userTurnId: "t2",
          promptVersion: "v0.3.0", modelId: "m", tier: "repo_rule",
          category: "boundary", scope: "project", canonicalTopic: "t2",
          humanSummary: "s2", exportTarget: "L1_RULE", draftContent: "d2", confidence: 0.9,
          evidence: { ...baseEv, heuristicTags: [] }, createdAt: 1,
        },
        {
          episodeId: "ep:3", sessionId: "s1", projectKey: "p1", userTurnId: "t3",
          promptVersion: "v0.3.0", modelId: "m", tier: "global_stage",
          category: "human_sop", scope: "global", canonicalTopic: "t3",
          humanSummary: "s3", exportTarget: "L2_SKILL", draftContent: "d3", confidence: 0.9,
          evidence: { ...baseEv, heuristicTags: [] }, createdAt: 1,
        },
      ],
    });
    assert.equal(calls, 3);
    assert.equal(res.tier1FeatureBriefs.length, 1);
    assert.equal(res.tier2RepoGaps.length, 1);
    assert.equal(res.tier3AlreadyCovered.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
