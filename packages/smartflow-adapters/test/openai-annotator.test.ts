import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTokenAmount, type InteractionEpisode } from "@smartflow/core";
import {
  buildAnnotatorMessages,
  OpenAiAnnotator,
  parseAnnotatorJson,
  resolveLlmConfigFromObjects,
} from "../llm/openai-annotator.js";

test("resolveLlmConfigFromObjects: respects env > smartflow config > pi models.json flash priority", () => {
  const piModels = {
    providers: {
      catboss: {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3425/v1/",
        apiKey: "secret-pi",
        models: [
          { id: "catpaw-cli/kimi-k3" },
          { id: "friday-personal/glm-5.3-flash" },
        ],
      },
    },
  };

  // Fallback to pi models.json
  const fromPi = resolveLlmConfigFromObjects({ piModels });
  assert.equal(fromPi?.source, "pi_models");
  assert.equal(fromPi?.baseUrl, "http://127.0.0.1:3425/v1");
  assert.equal(fromPi?.model, "friday-personal/glm-5.3-flash");

  // Cross-provider ranking picks higher-priority exact flash model over earlier provider's prefixed model
  const multiProvider = {
    providers: {
      ...piModels.providers,
      direct: {
        api: "openai-completions",
        baseUrl: "https://direct.example/v1",
        apiKey: "secret-direct",
        models: [{ id: "glm-5.3-flash" }],
      },
    },
  };
  const bestFromPi = resolveLlmConfigFromObjects({ piModels: multiProvider });
  assert.equal(bestFromPi?.baseUrl, "https://direct.example/v1");
  assert.equal(bestFromPi?.model, "glm-5.3-flash");

  // smartflow config overrides pi models.json
  const fromCfg = resolveLlmConfigFromObjects({
    smartFlowConfig: {
      sync: { lookbackDays: 30 },
      llm: { baseUrl: "https://cfg.example/v1", apiKey: "cfg-key", model: "deepseek-v4-flash" },
    },
    piModels,
  });
  assert.equal(fromCfg?.source, "smartflow_config");
  assert.equal(fromCfg?.model, "deepseek-v4-flash");

  // env overrides all
  const fromEnv = resolveLlmConfigFromObjects({
    env: {
      SMARTFLOW_LLM_BASE_URL: "https://env.example/v1",
      SMARTFLOW_LLM_API_KEY: "env-key",
      SMARTFLOW_LLM_MODEL: "custom-flash",
    },
    smartFlowConfig: {
      sync: { lookbackDays: 30 },
      llm: { baseUrl: "https://cfg.example/v1", apiKey: "cfg-key", model: "deepseek-v4-flash" },
    },
    piModels,
  });
  assert.equal(fromEnv?.source, "env");
  assert.equal(fromEnv?.model, "custom-flash");
});

test("parseAnnotatorJson: handles raw JSON object, fenced ```json block, and bare array", () => {
  const fromFence = parseAnnotatorJson(
    "```json\n{\"items\":[{\"episode_id\":\"ep:1\",\"category\":\"boundary\"}]}\n```",
  );
  assert.equal(fromFence.length, 1);
  assert.equal(fromFence[0].episode_id, "ep:1");

  const fromArr = parseAnnotatorJson('[{"episode_id":"ep:2","category":"one_off"}]');
  assert.equal(fromArr.length, 1);
  assert.equal(fromArr[0].episode_id, "ep:2");
});

test("OpenAiAnnotator.annotateBatch: sends temperature=0, parses one_off->NONE and boundary->L1_RULE", async () => {
  const origFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> | undefined;

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  {
                    episode_id: "ep:aaa111",
                    tier: "global_stage",
                    category: "boundary",
                    scope: "global",
                    canonical_topic: "no-auto-push",
                    human_summary: "禁止擅自 git push",
                    export_target: "L1_RULE",
                    draft_rule_or_spec: "完成本地修改后禁止擅自 git push，需先由人类确认。",
                    confidence: 0.94,
                  },
                  {
                    episode_id: "ep:bbb222",
                    tier: "none",
                    category: "one_off",
                    scope: "project",
                    canonical_topic: "button-height-285",
                    human_summary: "把按钮高度改为 285",
                    export_target: "L1_RULE", // should be coerced to NONE for one_off
                    draft_rule_or_spec: "should be stripped",
                    confidence: 0.99,
                  },
                  {
                    episode_id: "ep:ccc333",
                    tier: "feature_brief",
                    feature_key: "secure-refund-tobepay",
                    category: "domain_context",
                    scope: "project",
                    canonical_topic: "use-new-refund-config",
                    human_summary: "代支付走新配置 security_and_refund",
                    export_target: "FEATURE_BRIEF",
                    draft_rule_or_spec: "本次代支付改 security_and_refund，别动老配置。",
                    confidence: 0.95,
                  },
                ],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const annotator = new OpenAiAnnotator({
      config: {
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "dummy-test-key",
        model: "glm-5.3-flash",
        source: "env",
      },
    });

    const ep1: InteractionEpisode = {
      episodeId: "ep:aaa111",
      sessionId: "pi:s1",
      agent: "pi",
      projectKey: "honour",
      timestamp: 1_700_000_000_000,
      userTurnId: "pi:s1:u1",
      userText: "改完别推",
      prevContext: { touchedFiles: [], execCommands: [] },
      nextResponse: {
        assistantTurnIds: [],
        reworkedFiles: [],
        followupTurnCount: 1,
        followupBurnTokens: 1000,
      },
      heuristicTags: ["boundary_cue"],
      priorityScore: 40,
    };
    const ep2: InteractionEpisode = {
      ...ep1,
      episodeId: "ep:bbb222",
      userTurnId: "pi:s1:u2",
      userText: "把按钮高度改成 285",
    };
    const ep3: InteractionEpisode = {
      ...ep1,
      episodeId: "ep:ccc333",
      userTurnId: "pi:s1:u3",
      gitBranch: "feature/secure-refund",
      userText: "走 security_and_refund",
    };

    const verdicts = await annotator.annotateBatch({
      episodes: [ep1, ep2, ep3],
      knownTopics: ["no-auto-push"],
      promptVersion: "v0.3.0",
    });

    assert.equal(capturedBody?.temperature, 0);
    assert.equal(verdicts.length, 3);
    assert.equal(verdicts[0].tier, "global_stage");
    assert.equal(verdicts[0].exportTarget, "L1_RULE");
    assert.equal(verdicts[0].scope, "global");
    assert.equal(verdicts[1].tier, "none");
    assert.equal(verdicts[1].category, "one_off");
    assert.equal(verdicts[1].exportTarget, "NONE");
    assert.equal(verdicts[1].draftContent, "");
    assert.equal(verdicts[2].tier, "feature_brief");
    assert.equal(verdicts[2].featureKey, "secure-refund-tobepay");
    assert.equal(verdicts[2].exportTarget, "FEATURE_BRIEF");
    void emptyTokenAmount;
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("buildAnnotatorMessages: emphasizes Project-First repo_rule default and strict global_stage criteria", () => {
  const messages = buildAnnotatorMessages({
    episodes: [],
    knownTopics: [],
    promptVersion: "v0.3.0",
  });
  const systemPrompt = messages.find((m) => m.role === "system")?.content ?? "";
  assert.match(systemPrompt, /默认归属当前项目.*"repo_rule"/u);
  assert.match(systemPrompt, /仅当用户显式声明跨所有项目生效/u);
});
