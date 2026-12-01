import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateUpgradeGate,
  routeSignalCandidate,
  type AssetRecord,
  type Signal,
} from "../index.js";

const makeSig = (
  signalId: string,
  signalType: Signal["signalType"],
  sessionId: string,
  payload: Record<string, unknown> = {},
): Signal => ({
  signalId,
  signalType,
  projectKey: "demo",
  fingerprint: "fp1",
  sessionId,
  detectedAt: 1_700_000_000_000,
  confidence: 0.9,
  evidenceIds: ["e1"],
  payload,
  status: "raw",
});

test("evaluateUpgradeGate: single occurrence stays pooled, >=2 passes", () => {
  assert.equal(
    evaluateUpgradeGate([makeSig("s1", "trap", "pi:1")]).passed,
    false,
  );
  assert.equal(
    evaluateUpgradeGate([
      makeSig("s1", "trap", "pi:1"),
      makeSig("s2", "trap", "pi:1"),
    ]).passed,
    true,
  );
  assert.equal(
    evaluateUpgradeGate([
      makeSig("s1", "trap", "pi:1"),
      makeSig("s2", "trap", "claude:2"),
    ]).passed,
    true,
  );
});

test("routeSignalCandidate: routes workflow -> L2, normal trap -> L1, redline -> L3", () => {
  const wf = routeSignalCandidate({
    signalType: "workflow",
    signals: [
      makeSig("w1", "workflow", "pi:1", { stepCount: 3, skeletons: ["a", "b", "c"] }),
      makeSig("w2", "workflow", "pi:2", { stepCount: 3, skeletons: ["a", "b", "c"] }),
    ],
  });
  assert.equal(wf.action, "draft_l2");
  assert.equal(wf.targetLevel, "L2_SKILL");

  const trap = routeSignalCandidate({
    signalType: "trap",
    signals: [
      makeSig("t1", "trap", "pi:1", { act1: { rawCommand: "mvn compile" } }),
      makeSig("t2", "trap", "claude:2", { act1: { rawCommand: "mvn compile" } }),
    ],
  });
  assert.equal(trap.action, "draft_l1");
  assert.equal(trap.targetLevel, "L1_RULE");

  const danger = routeSignalCandidate({
    signalType: "correction",
    signals: [
      makeSig("c1", "correction", "pi:1", { userText: "never run git push --force on main" }),
      makeSig("c2", "correction", "pi:2", { userText: "don't git push -f" }),
    ],
  });
  assert.equal(danger.action, "draft_l3");
  assert.equal(danger.targetLevel, "L3_HOOK");
});

test("routeSignalCandidate: active L1 rule violated -> L3 Hook if verifiable else rewrite L1", () => {
  const activeRule: AssetRecord = {
    assetId: "asset:1",
    level: "L1_RULE",
    scope: "project",
    projectKey: "demo",
    title: "Use --dry-run first",
    fingerprint: "fp1",
    targetPaths: ["AGENTS.md"],
    contentHash: "abc",
    status: "active",
    evidenceSignalIds: ["t0"],
    violationCount: 0,
    createdAt: 1_700_000_000_000,
  };

  const upgraded = routeSignalCandidate({
    signalType: "trap",
    signals: [
      makeSig("t1", "trap", "pi:1", { act1: { rawCommand: "mvn compile" } }),
      makeSig("t2", "trap", "pi:2", { act1: { rawCommand: "mvn compile" } }),
    ],
    existingAsset: activeRule,
  });
  assert.equal(upgraded.action, "upgrade_to_l3");
  assert.equal(upgraded.targetLevel, "L3_HOOK");
  assert.equal(upgraded.violatedAssetId, "asset:1");
  assert.equal(upgraded.nextViolationCount, 1);

  const nonVerifiable = routeSignalCandidate({
    signalType: "correction",
    signals: [
      makeSig("c1", "correction", "pi:1", { userText: "回答要更简洁一些" }),
      makeSig("c2", "correction", "pi:2", { userText: "不要写太长解释" }),
    ],
    existingAsset: activeRule,
  });
  assert.equal(nonVerifiable.action, "rewrite_l1");
  assert.equal(nonVerifiable.targetLevel, "L1_RULE");
});
