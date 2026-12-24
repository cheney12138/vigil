import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { FsArtifactRegistry } from '../src/adapters/managed-artifacts/fs-artifact-registry.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  createArtifactEffectivenessEnricher,
  enrichManagedArtifactsWithEffectiveness,
} from '../src/adapters/smartflow/artifact-effectiveness-evaluator.js';
import { handleAgyPreToolUse } from '../src/app/agy-hook.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleCopilotHook } from '../src/app/copilot-hook.js';
import {
  computeActiveDays,
  evaluateL1RuleEffectiveness,
  evaluateL2SkillEffectiveness,
  evaluateL3GuardEffectiveness,
} from '../src/domain/artifact-effectiveness.js';
import type { ManagedArtifactsSnapshot } from '../src/domain/managed-artifacts.js';

const DAY_MS = 86_400_000;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTraceSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assets (
      asset_id TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      scope TEXT NOT NULL,
      project_key TEXT,
      title TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      signal_fingerprint TEXT,
      target_paths_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      evidence_signal_ids TEXT NOT NULL,
      violation_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      created_at INTEGER NOT NULL,
      adopted_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS signals (
      signal_id TEXT PRIMARY KEY,
      signal_type TEXT NOT NULL,
      project_key TEXT,
      fingerprint TEXT NOT NULL,
      session_id TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      evidence_ids_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'raw'
    );
    CREATE TABLE IF NOT EXISTS tool_invocations (
      invocation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      raw_tool_name TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      raw_command TEXT,
      cmd_skeleton TEXT,
      primary_target TEXT
    );
    CREATE TABLE IF NOT EXISTS policy_hits (
      hit_id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      agent TEXT NOT NULL,
      project_key TEXT,
      rule_id TEXT NOT NULL,
      rule_kind TEXT NOT NULL,
      decision TEXT NOT NULL,
      tool_name TEXT,
      target TEXT,
      asset_id TEXT
    );
  `);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Domain Artifact Effectiveness Pure Functions', () => {
  it('computes active days safely for ms, seconds, and invalid timestamps', () => {
    const now = 1_750_000_000_000;
    expect(computeActiveDays(undefined, now)).toBe(0);
    expect(computeActiveDays(0, now)).toBe(0);
    expect(computeActiveDays(now - 5 * DAY_MS, now)).toBe(5);
    expect(computeActiveDays(Math.floor((now - 3 * DAY_MS) / 1000), now)).toBe(3);
  });

  it('evaluates L1 rule effectiveness across effective, violated, dormant, and observing states', () => {
    const fullDrop = evaluateL1RuleEffectiveness({
      activeDays: 10,
      beforeRecurrenceCount: 4,
      afterRecurrenceCount: 0,
    });
    expect(fullDrop.status).toBe('effective');
    expect(fullDrop.badgeLabel).toContain('-100%');
    expect(fullDrop.recurrenceDeltaRatio).toBe(-1);

    const partialDrop = evaluateL1RuleEffectiveness({
      activeDays: 10,
      beforeRecurrenceCount: 4,
      afterRecurrenceCount: 1,
    });
    expect(partialDrop.status).toBe('effective');
    expect(partialDrop.badgeLabel).toContain('-75%');
    expect(partialDrop.recurrenceDeltaRatio).toBe(-0.75);

    const violated = evaluateL1RuleEffectiveness({
      activeDays: 6,
      beforeRecurrenceCount: 3,
      afterRecurrenceCount: 2,
      assetStatus: 'violated',
      violationCount: 2,
    });
    expect(violated.status).toBe('violated');
    expect(violated.suggestedAction).toBe('upgrade_l3');

    const dormant = evaluateL1RuleEffectiveness({
      activeDays: 16,
      beforeRecurrenceCount: 0,
      afterRecurrenceCount: 0,
    });
    expect(dormant.status).toBe('dormant');
    expect(dormant.suggestedAction).toBe('uninstall_dormant');

    const observing = evaluateL1RuleEffectiveness({
      activeDays: 2,
      beforeRecurrenceCount: 1,
      afterRecurrenceCount: 0,
    });
    expect(observing.status).toBe('observing');
  });

  it('evaluates L2 skill effectiveness across invoked, dormant, and observing states', () => {
    const invoked = evaluateL2SkillEffectiveness({
      activeDays: 5,
      skillInvocationCount: 3,
    });
    expect(invoked.status).toBe('effective');
    expect(invoked.skillInvocationCount).toBe(3);
    expect(invoked.estimatedSavedSeconds).toBe(75);

    const dormant = evaluateL2SkillEffectiveness({
      activeDays: 14,
      skillInvocationCount: 0,
    });
    expect(dormant.status).toBe('dormant');
    expect(dormant.suggestedAction).toBe('uninstall_dormant');

    const observing = evaluateL2SkillEffectiveness({
      activeDays: 3,
      skillInvocationCount: 0,
    });
    expect(observing.status).toBe('observing');
  });

  it('evaluates L3 guard effectiveness across effective, high_noise, dormant, and observing states', () => {
    const effective = evaluateL3GuardEffectiveness({
      activeDays: 7,
      denyCount: 4,
      confirmCount: 1,
      overrideAllowCount: 1,
      lastHitAt: 1_750_000_000_000,
    });
    expect(effective.status).toBe('effective');
    expect(effective.precisionRate).toBeCloseTo(5 / 6, 4);

    const highNoise = evaluateL3GuardEffectiveness({
      activeDays: 7,
      denyCount: 1,
      confirmCount: 1,
      overrideAllowCount: 3,
    });
    expect(highNoise.status).toBe('high_noise');
    expect(highNoise.suggestedAction).toBe('narrow_or_remove');
    expect(highNoise.precisionRate).toBeCloseTo(0.4, 4);
    expect(highNoise.badgeLabel).toContain('误拦偏高');
    expect(highNoise.badgeLabel).not.toContain('误放行');

    // Human-confirmed approvals on confirm-action rules must count as effective, NOT high_noise / 误放行
    const humanConfirmGate = evaluateL3GuardEffectiveness({
      activeDays: 10,
      denyCount: 12,
      confirmCount: 10,
      confirmAllowCount: 161,
      overrideAllowCount: 0,
    });
    expect(humanConfirmGate.status).toBe('effective');
    expect(humanConfirmGate.suggestedAction).toBeUndefined();
    expect(humanConfirmGate.precisionRate).toBe(1);
    expect(humanConfirmGate.confirmCount).toBe(171);
    expect(humanConfirmGate.overrideAllowCount).toBe(0);
    expect(humanConfirmGate.badgeLabel).toContain('已拦截 12 次');
    expect(humanConfirmGate.badgeLabel).toContain('人工确认 171 次');
    expect(humanConfirmGate.detail).toContain('人工确认放行 161 次');
    expect(humanConfirmGate.detail).not.toContain('误放行');

    const dormant = evaluateL3GuardEffectiveness({
      activeDays: 20,
      denyCount: 0,
      confirmCount: 0,
      overrideAllowCount: 0,
    });
    expect(dormant.status).toBe('dormant');

    const observing = evaluateL3GuardEffectiveness({
      activeDays: 2,
      denyCount: 0,
      confirmCount: 0,
      overrideAllowCount: 0,
    });
    expect(observing.status).toBe('observing');
  });
});

describe('SQLite Post-Enable Effectiveness Evaluator & FsArtifactRegistry Integration', () => {
  it('enriches L1 handbook rules, L2 managed skills, and L3 policy guards and updates summary counts', async () => {
    const dir = await makeTempDir('vigil-eff-sqlite-');
    const dbPath = join(dir, 'trace.db');
    const now = 1_750_000_000_000;
    const anchor10d = now - 10 * DAY_MS;
    const anchor20d = now - 20 * DAY_MS;

    const projectRulesPath = join(dir, 'project-rules.json');
    await writeFile(
      projectRulesPath,
      JSON.stringify({
        version: 1,
        commandGuards: [
          { id: 'guard-push', pattern: 'git push', action: 'deny', reason: 'block push' },
        ],
        codeRules: [{ id: 'code-no-eval', files: ['**/*.ts'], forbidPattern: 'eval\\(', severity: 'red', reason: 'no eval' }],
        deliveryContracts: [],
      }),
      'utf8',
    );

    const globalRulesPath = join(dir, 'global-rules.json');
    await writeFile(
      globalRulesPath,
      JSON.stringify({
        version: 1,
        commandGuards: [
          { id: 'guard-reset', pattern: 'git reset --hard', action: 'deny', reason: 'no reset' },
        ],
        codeRules: [],
        deliveryContracts: [],
      }),
      'utf8',
    );

    const l1EffectivePath = join(dir, 'handbook-eff.md');
    const l1ViolatedPath = join(dir, 'handbook-violated.md');
    await writeFile(l1EffectivePath, '# rule 1', 'utf8');
    await writeFile(l1ViolatedPath, '# rule 2', 'utf8');

    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);

    // L1 effective rule: 3 signals before anchor in 30d window, 0 after
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, violation_count, created_at)
       VALUES (?, 'L1_RULE', 'project', 'repo-alpha', ?, ?, ?, ?, 'h1', 'active', '[]', 0, ?)`,
    ).run(
      'asset-l1-eff',
      '运行 vitest 前先 build workspaces',
      'signal:trap:project:trap-vitest-build',
      'trap-vitest-build',
      JSON.stringify([l1EffectivePath]),
      anchor10d,
    );

    for (let i = 0; i < 3; i += 1) {
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json)
         VALUES (?, 'trap', 'repo-alpha', 'trap-vitest-build', ?, ?, '[]', '{}')`,
      ).run(`sig-before-${i}`, `s-${i}`, anchor10d - (i + 1) * DAY_MS);
    }
    // Same fingerprint in another project must NOT pollute repo-alpha
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json)
       VALUES ('sig-other-proj', 'trap', 'repo-beta', 'trap-vitest-build', 's-other', ?, '[]', '{}')`,
    ).run(now - DAY_MS);

    // L1 violated rule: matched by target_paths_json + violated status / after recurrence
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, violation_count, created_at)
       VALUES (?, 'L1_RULE', 'global', NULL, ?, ?, NULL, ?, 'h2', 'violated', '[]', 2, ?)`,
    ).run(
      'asset-l1-violated',
      '禁止直接改 dist',
      'signal:correction:global:fp-no-dist',
      JSON.stringify([l1ViolatedPath]),
      anchor10d,
    );
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json)
       VALUES ('sig-after-1', 'correction', NULL, 'fp-no-dist', 's-10', ?, '[]', '{}')`,
    ).run(now - 2 * DAY_MS);
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json)
       VALUES ('sig-after-2', 'correction', NULL, 'fp-no-dist', 's-11', ?, '[]', '{}')`,
    ).run(now - DAY_MS);

    // L2 invoked skill: 2 invocations after anchor
    db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, primary_target)
       VALUES ('inv-1', 's1', 't1', 1, ?, 'Bash', 'Bash', 'exec', 'bash ~/.vigil/skills/demo-verify/scripts/run.sh', NULL)`,
    ).run(now - 2 * DAY_MS);
    db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, primary_target)
       VALUES ('inv-2', 's1', 't2', 2, ?, 'Bash', 'Bash', 'exec', 'bash ./scripts/run.sh', '/home/u/.vigil/skills/demo-verify/scripts/run.sh')`,
    ).run(now - DAY_MS);
    // Invocation before anchor must NOT count
    db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, primary_target)
       VALUES ('inv-old', 's0', 't0', 1, ?, 'Bash', 'Bash', 'exec', 'bash demo-verify/run.sh', NULL)`,
    ).run(anchor10d - DAY_MS);

    // L3 policy_guard (project): 1 deny + 3 allow -> high_noise (75% override)
    db.prepare(
      `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision)
       VALUES ('ph-1', ?, 'claude-code', 'repo-alpha', 'code-no-eval', 'code_rule', 'deny')`,
    ).run(now - 4 * DAY_MS);
    for (let i = 0; i < 3; i += 1) {
      db.prepare(
        `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision)
         VALUES (?, ?, 'claude-code', 'repo-alpha', 'guard-push', 'command_guard', 'allow')`,
      ).run(`ph-allow-${i}`, now - (3 - i) * DAY_MS);
    }

    // L3 policy_guard (global): 2 deny -> effective
    db.prepare(
      `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision)
       VALUES ('ph-g1', ?, 'codex', NULL, 'guard-reset', 'command_guard', 'deny'),
              ('ph-g2', ?, 'antigravity', NULL, 'guard-reset', 'command_guard', 'deny')`,
    ).run(now - 3 * DAY_MS, now - DAY_MS);

    db.close();

    const baseSnapshot: ManagedArtifactsSnapshot = {
      scannedAt: now,
      vigilRoot: join(dir, '.vigil'),
      handbookDir: join(dir, '.vigil', 'handbook'),
      items: [
        {
          id: 'handbook-rule:asset-l1-eff',
          category: 'handbook_rule',
          scope: 'project',
          projectName: 'repo-alpha',
          title: '运行 vitest 前先 build workspaces',
          description: 'rule',
          origin: 'handbook',
          targetPath: l1EffectivePath,
          displayPath: l1EffectivePath,
          status: 'active',
          removable: true,
          updatedAt: anchor10d,
        },
        {
          id: 'handbook-rule:unmatched-id',
          category: 'handbook_rule',
          scope: 'global',
          title: '禁止直接改 dist',
          description: 'rule',
          origin: 'handbook',
          targetPath: l1ViolatedPath,
          displayPath: l1ViolatedPath,
          status: 'active',
          removable: true,
          updatedAt: anchor10d,
        },
        {
          id: 'managed-skill:demo-verify',
          category: 'handbook_skill',
          scope: 'global',
          title: 'demo-verify',
          description: 'skill',
          origin: 'skill',
          targetPath: join(dir, '.vigil', 'skills', 'demo-verify', 'scripts', 'run.sh'),
          displayPath: '~/.vigil/skills/demo-verify/scripts/run.sh',
          status: 'active',
          removable: true,
          updatedAt: anchor10d,
        },
        {
          id: 'managed-skill:unused-old-skill',
          category: 'handbook_skill',
          scope: 'global',
          title: 'unused-old-skill',
          description: 'skill',
          origin: 'skill',
          targetPath: join(dir, '.vigil', 'skills', 'unused-old-skill', 'scripts', 'run.sh'),
          displayPath: '~/.vigil/skills/unused-old-skill/scripts/run.sh',
          status: 'active',
          removable: true,
          updatedAt: anchor20d,
        },
        {
          id: 'policy:project:repo-alpha',
          category: 'policy_guard',
          scope: 'project',
          projectName: 'repo-alpha',
          title: 'repo-alpha policy',
          description: 'policy',
          origin: 'policy',
          targetPath: projectRulesPath,
          displayPath: projectRulesPath,
          status: 'active',
          removable: true,
          updatedAt: anchor10d,
        },
        {
          id: 'policy:global',
          category: 'policy_guard',
          scope: 'global',
          title: 'global policy',
          description: 'policy',
          origin: 'policy',
          targetPath: globalRulesPath,
          displayPath: globalRulesPath,
          status: 'active',
          removable: true,
          updatedAt: anchor10d,
        },
        {
          id: 'hook:claude-code',
          category: 'hook',
          scope: 'global',
          title: 'Claude Hook',
          description: 'hook',
          origin: 'hook',
          targetPath: join(dir, 'settings.json'),
          displayPath: '~/.claude/settings.json',
          status: 'active',
          removable: true,
        },
        {
          id: 'skill-link:claude:demo-verify',
          category: 'handbook_skill',
          scope: 'global',
          title: 'Claude Skill Link',
          description: 'link',
          origin: 'link',
          targetPath: join(dir, 'link'),
          displayPath: '~/.claude/skills/vigil-demo-verify',
          status: 'active',
          removable: true,
        },
      ],
      summary: {
        activeCount: 8,
        legacyCount: 0,
        hookCount: 1,
        fenceCount: 0,
        handbookRuleCount: 2,
        policyGuardCount: 2,
        totalEstimatedTokens: 100,
      },
    };

    const enriched = enrichManagedArtifactsWithEffectiveness(baseSnapshot, {
      dbPath,
      nowMs: now,
    });

    const byId = new Map(enriched.items.map((item) => [item.id, item]));
    expect(byId.get('handbook-rule:asset-l1-eff')?.effectiveness?.status).toBe('effective');
    expect(byId.get('handbook-rule:asset-l1-eff')?.effectiveness?.beforeRecurrenceCount).toBe(3);
    expect(byId.get('handbook-rule:asset-l1-eff')?.effectiveness?.afterRecurrenceCount).toBe(0);

    expect(byId.get('handbook-rule:unmatched-id')?.effectiveness?.status).toBe('violated');
    expect(byId.get('handbook-rule:unmatched-id')?.effectiveness?.suggestedAction).toBe('upgrade_l3');

    expect(byId.get('managed-skill:demo-verify')?.effectiveness?.status).toBe('effective');
    expect(byId.get('managed-skill:demo-verify')?.effectiveness?.skillInvocationCount).toBe(2);

    expect(byId.get('managed-skill:unused-old-skill')?.effectiveness?.status).toBe('dormant');

    expect(byId.get('policy:project:repo-alpha')?.effectiveness?.status).toBe('high_noise');
    expect(byId.get('policy:project:repo-alpha')?.effectiveness?.denyCount).toBe(1);
    expect(byId.get('policy:project:repo-alpha')?.effectiveness?.overrideAllowCount).toBe(3);

    expect(byId.get('policy:global')?.effectiveness?.status).toBe('effective');
    expect(byId.get('policy:global')?.effectiveness?.denyCount).toBe(2);

    expect(byId.get('hook:claude-code')?.effectiveness).toBeUndefined();
    expect(byId.get('skill-link:claude:demo-verify')?.effectiveness).toBeUndefined();

    // effective: asset-l1-eff, demo-verify, policy:global (3)
    // attention: unmatched-id (violated), unused-old-skill (dormant), policy:project:repo-alpha (high_noise) (3)
    expect(enriched.summary.effectiveCount).toBe(3);
    expect(enriched.summary.attentionCount).toBe(3);
  });

  it('aggregates policy_hits by project_key/NULL when rules.json has no explicit rule IDs and stays fail-open', async () => {
    const dir = await makeTempDir('vigil-eff-fallback-');
    const dbPath = join(dir, 'trace.db');
    const emptyRulesPath = join(dir, 'empty-rules.json');
    await writeFile(emptyRulesPath, '{"version": 1}', 'utf8');

    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    db.prepare(
      `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision)
       VALUES ('h1', ?, 'claude-code', 'proj-z', 'dyn-1', 'command_guard', 'deny'),
              ('h2', ?, 'claude-code', 'proj-z', 'dyn-2', 'command_guard', 'confirm')`,
    ).run(1_750_000_000_000, 1_750_000_001_000);
    db.close();

    const snapshot: ManagedArtifactsSnapshot = {
      scannedAt: 1_750_000_010_000,
      vigilRoot: join(dir, '.vigil'),
      handbookDir: join(dir, '.vigil', 'handbook'),
      items: [
        {
          id: 'policy:project:proj-z',
          category: 'policy_guard',
          scope: 'project',
          projectName: 'proj-z',
          title: 'proj-z policy',
          description: 'policy',
          origin: 'policy',
          targetPath: emptyRulesPath,
          displayPath: emptyRulesPath,
          status: 'active',
          removable: true,
          updatedAt: 1_749_900_000_000,
        },
      ],
      summary: {
        activeCount: 1,
        legacyCount: 0,
        hookCount: 0,
        fenceCount: 0,
        handbookRuleCount: 0,
        policyGuardCount: 1,
        totalEstimatedTokens: 0,
      },
    };

    const enriched = createArtifactEffectivenessEnricher({ dbPath })(snapshot);
    expect(enriched.items[0]?.effectiveness?.status).toBe('effective');
    expect(enriched.items[0]?.effectiveness?.denyCount).toBe(1);
    expect(enriched.items[0]?.effectiveness?.confirmCount).toBe(1);

    // Fail-open: missing dbPath in VITEST env returns snapshot unchanged
    expect(enrichManagedArtifactsWithEffectiveness(snapshot)).toBe(snapshot);

    // Fail-open: non-existent dbPath returns snapshot unchanged
    expect(
      enrichManagedArtifactsWithEffectiveness(snapshot, { dbPath: join(dir, 'missing.db') }),
    ).toBe(snapshot);

    // Fail-open: DB with missing tables does not throw
    const emptyDbPath = join(dir, 'empty.db');
    const emptyDb = new DatabaseSync(emptyDbPath);
    emptyDb.close();
    const fromEmptyDb = enrichManagedArtifactsWithEffectiveness(snapshot, {
      dbPath: emptyDbPath,
      nowMs: 1_750_000_010_000,
    });
    expect(fromEmptyDb.items[0]?.effectiveness?.status).toBe('observing');
  });

  it('wires snapshotEnricher into FsArtifactRegistry.inspectSnapshot() and separates confirm approvals from deny overrides', async () => {
    const home = await makeTempDir('vigil-registry-enricher-');
    const agentPulseDir = join(home, '.agentpulse');
    await mkdir(agentPulseDir, { recursive: true });
    await writeFile(
      join(agentPulseDir, 'rules.json'),
      JSON.stringify({
        version: 1,
        commandGuards: [
          { id: 'g-confirm', pattern: 'git push', action: 'confirm', reason: 'r' },
          { id: 'g-deny-strict', pattern: 'rm -rf', action: 'deny', reason: 'd' },
        ],
      }),
      'utf8',
    );

    const dbPath = join(home, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    // 5 human approvals on confirm rule -> valid human confirmation (effective, NOT high_noise)
    db.prepare(
      `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision)
       VALUES ('hit-1', ?, 'claude-code', NULL, 'g-confirm', 'command_guard', 'allow'),
              ('hit-2', ?, 'claude-code', NULL, 'g-confirm', 'command_guard', 'allow'),
              ('hit-3', ?, 'claude-code', NULL, 'g-confirm', 'command_guard', 'allow'),
              ('hit-4', ?, 'claude-code', NULL, 'g-confirm', 'command_guard', 'allow'),
              ('hit-5', ?, 'claude-code', NULL, 'g-confirm', 'command_guard', 'allow')`,
    ).run(Date.now() - 5_000, Date.now() - 4_000, Date.now() - 3_000, Date.now() - 2_000, Date.now() - 1_000);
    db.close();

    const handbookStore = new FsHandbookStore({ homeDir: home });
    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore,
      snapshotEnricher: createArtifactEffectivenessEnricher({ dbPath }),
    });

    const snapshot = await registry.inspectSnapshot();
    const globalPolicy = snapshot.items.find((i) => i.id === 'policy:global');
    expect(globalPolicy?.effectiveness?.status).toBe('effective');
    expect(globalPolicy?.effectiveness?.confirmCount).toBe(5);
    expect(globalPolicy?.effectiveness?.overrideAllowCount).toBe(0);
    expect(globalPolicy?.effectiveness?.badgeLabel).toContain('人工确认 5 次');
    expect(globalPolicy?.effectiveness?.detail).toContain('人工确认放行 5 次');
    expect(globalPolicy?.effectiveness?.detail).not.toContain('误放行');
    expect(snapshot.summary.effectiveCount).toBe(1);
    expect(snapshot.summary.attentionCount).toBe(0);

    // Now add 3 manual overrides on a hard-deny rule -> should flag high_noise with accurate copy
    const db2 = new DatabaseSync(dbPath);
    db2.prepare(
      `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision)
       VALUES ('deny-ov-1', ?, 'claude-code', NULL, 'g-deny-strict', 'command_guard', 'allow'),
              ('deny-ov-2', ?, 'claude-code', NULL, 'g-deny-strict', 'command_guard', 'allow'),
              ('deny-ov-3', ?, 'claude-code', NULL, 'g-deny-strict', 'command_guard', 'allow')`,
    ).run(Date.now() - 300, Date.now() - 200, Date.now() - 100);
    db2.close();

    const noisySnapshot = await registry.inspectSnapshot();
    const noisyGlobal = noisySnapshot.items.find((i) => i.id === 'policy:global');
    expect(noisyGlobal?.effectiveness?.status).toBe('high_noise');
    expect(noisyGlobal?.effectiveness?.overrideAllowCount).toBe(3);
    expect(noisyGlobal?.effectiveness?.badgeLabel).toContain('误拦偏高');
    expect(noisyGlobal?.effectiveness?.badgeLabel).not.toContain('误放行');
    expect(noisySnapshot.summary.attentionCount).toBe(1);

    const throwingRegistry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore,
      snapshotEnricher: () => {
        throw new Error('boom');
      },
    });
    const fallbackSnapshot = await throwingRegistry.inspectSnapshot();
    expect(fallbackSnapshot.items.some((i) => i.id === 'policy:global')).toBe(true);
    expect(fallbackSnapshot.summary.attentionCount).toBeUndefined();
  });
});

describe('L3 Hook Manual Override (decision: allow) Backflow', () => {
  const samplePolicy = {
    version: 1 as const,
    commandGuards: [
      {
        id: 'guard-confirm-push',
        pattern: '\\bgit\\s+push\\b',
        action: 'confirm' as const,
        reason: '推送需确认',
        assetId: 'asset-guard-push',
      },
    ],
    codeRules: [],
    deliveryContracts: [],
  };

  it('records decision="allow" across Claude, Codex, AGY, and Copilot only on guardHit allow branches', async () => {
    const dir = await makeTempDir('vigil-hook-allow-');
    const dbPath = join(dir, 'trace.db');
    const repoDir = join(dir, 'my-repo');
    const codexHome = join(dir, '.codex');
    await mkdir(repoDir, { recursive: true });
    await mkdir(codexHome, { recursive: true });

    // 1) Claude PreToolUse guardHit -> allow & always_allow
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-c1',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
      },
      {
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-c2',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git push origin dev' },
      },
      {
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    // Claude non-guard PermissionRequest -> allow (must NOT record)
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-c3',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'ls -la' },
      },
      {
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );

    // 2) Codex PreToolUse guardHit -> allow & always_allow
    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-x1',
        cwd: repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'git push origin main'] },
      },
      {
        codexRoot: codexHome,
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-x2',
        cwd: repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'git push origin feat'] },
      },
      {
        codexRoot: codexHome,
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    // Codex PermissionRequest without guardHit -> allow (must NOT record)
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-x3',
        cwd: repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'echo hello'] },
      },
      {
        codexRoot: codexHome,
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );

    // 3) AGY PreToolUse guardHit -> allow (should record ONLY allow, not duplicate confirm)
    const agyDecision = await handleAgyPreToolUse(
      {
        toolName: 'run_command',
        args: { CommandLine: 'git push origin main', Cwd: '/work/my-repo' },
      },
      {
        cwd: '/work/my-repo',
        policy: samplePolicy,
        policyDbPath: dbPath,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    expect(agyDecision).toEqual({ decision: 'allow' });

    // 4) Copilot PreToolUse confirm guardHit -> 无交互弹窗时安全阻断返回 deny 并记录 deny；non-guard 不记录
    const copilotConfirm = await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 's-cp1',
        cwd: repoDir,
        toolName: 'bash',
        toolArgs: { command: 'git push origin main' },
      },
      {
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
      },
    );
    expect(copilotConfirm.stdoutJson).toMatchObject({ permissionDecision: 'deny' });
    await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 's-cp2',
        cwd: repoDir,
        toolName: 'bash',
        toolArgs: { command: 'npm test' },
      },
      {
        policy: samplePolicy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
      },
    );

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT agent, project_key, rule_id, decision, asset_id FROM policy_hits ORDER BY timestamp ASC')
      .all() as Array<{
      agent: string;
      project_key: string | null;
      rule_id: string;
      decision: string;
      asset_id: string | null;
    }>;
    db.close();

    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.agent !== 'copilot').every((r) => r.decision === 'allow')).toBe(true);
    expect(rows.filter((r) => r.agent === 'copilot').every((r) => r.decision === 'deny')).toBe(true);
    expect(rows.every((r) => r.rule_id === 'guard-confirm-push')).toBe(true);
    expect(rows.every((r) => r.asset_id === 'asset-guard-push')).toBe(true);
    expect(rows.every((r) => r.project_key === 'my-repo')).toBe(true);
    expect(rows.filter((r) => r.agent === 'claude-code')).toHaveLength(2);
    expect(rows.filter((r) => r.agent === 'codex')).toHaveLength(2);
    expect(rows.filter((r) => r.agent === 'antigravity')).toHaveLength(1);
    expect(rows.filter((r) => r.agent === 'copilot')).toHaveLength(1);
  });
});
