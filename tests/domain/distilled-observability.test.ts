import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import {
  auditLegacyActiveAssets,
  buildDistilledObservabilitySummary,
  evaluateDistilledActiveRule,
  type DistilledActiveRuleItem,
  type DistilledRuleAuditRecord,
} from '../../src/domain/distillation/index.js';
import {
  buildDistilledObservabilitySnapshot,
  loadLegacyActiveAssets,
} from '../../src/adapters/smartflow/workbench/observability-aggregator.js';

describe('distilled active rule observability domain evaluator', () => {
  describe('L3_HOOK (hard_guard)', () => {
    it('marks rule as noisy when overrideAllowCount >= 2 and overrideRate > 0.3', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 10,
        observedSessions: 8,
        denyCount: 1,
        confirmCount: 1,
        overrideAllowCount: 2,
        warnCount: 0,
      });

      expect(res.ruleKind).toBe('hard_guard');
      expect(res.totalHits).toBe(4);
      expect(res.precisionRate).toBeCloseTo(0.5, 5);
      expect(res.status).toBe('noisy');
      expect(res.statusLabel).toBe('误伤偏多');
      expect(res.recommendation).toBe('narrow');
      expect(res.recommendationLabel).toBe('建议收窄或关闭');
      expect(res.verdictReason).toContain('人工放行 2 次');
    });

    it('marks rule as noisy when overbroadRegex is true even with 0 hits', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 3,
        observedSessions: 2,
        overbroadRegex: true,
      });

      expect(res.status).toBe('noisy');
      expect(res.recommendation).toBe('narrow');
      expect(res.precisionRate).toBeUndefined();
    });

    it('marks rule as effective when deny/confirm/warn > 0 and overrideRate <= 0.3', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 5,
        observedSessions: 4,
        denyCount: 3,
        confirmCount: 1,
        overrideAllowCount: 1,
        warnCount: 1,
      });

      expect(res.totalHits).toBe(6);
      expect(res.precisionRate).toBeCloseTo(5 / 6, 5);
      expect(res.status).toBe('effective');
      expect(res.statusLabel).toBe('生效中');
      expect(res.recommendation).toBe('keep');
      expect(res.recommendationLabel).toBe('继续保留');
      expect(res.verdictReason).toContain('已命中 6 次');
    });

    it('marks rule as unnecessary after 14+ active days and 5+ sessions with 0 hits', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 14,
        observedSessions: 5,
      });

      expect(res.status).toBe('unnecessary');
      expect(res.statusLabel).toBe('长期未命中');
      expect(res.recommendation).toBe('disable');
      expect(res.recommendationLabel).toBe('可考虑关闭');
      expect(res.verdictReason).toContain('14 天');
      expect(res.verdictReason).toContain('5 个会话');
    });

    it('marks rule as observing before 14 days or 5 sessions with 0 hits', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 10,
        observedSessions: 4,
      });

      expect(res.status).toBe('observing');
      expect(res.statusLabel).toBe('观察中');
      expect(res.recommendation).toBe('keep');
      expect(res.recommendationLabel).toBe('继续观察');
    });
  });

  describe('L1_RULE (soft_rule)', () => {
    it('marks rule as violated when violationCount >= 2 or afterRecurrenceCount >= 2 or isViolatedStatus', () => {
      const byViolations = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 6,
        observedSessions: 5,
        handbookReadCount: 1,
        violationCount: 2,
      });
      expect(byViolations.ruleKind).toBe('soft_rule');
      expect(byViolations.totalHits).toBe(3);
      expect(byViolations.status).toBe('violated');
      expect(byViolations.statusLabel).toBe('多次未遵守');
      expect(byViolations.recommendation).toBe('upgrade_to_l3');
      expect(byViolations.recommendationLabel).toBe('建议转为硬门禁');
      expect(byViolations.verdictReason).toContain('文字备忘拦不住');

      const byRecurrence = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 6,
        observedSessions: 5,
        afterRecurrenceCount: 3,
      });
      expect(byRecurrence.status).toBe('violated');
      expect(byRecurrence.verdictReason).toContain('复发 3 次');

      const byFlag = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 2,
        observedSessions: 1,
        isViolatedStatus: true,
      });
      expect(byFlag.status).toBe('violated');
    });

    it('marks rule as effective when before/after recurrence drops or handbook read without recurrence', () => {
      const dropped = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 10,
        observedSessions: 6,
        beforeRecurrenceCount: 4,
        afterRecurrenceCount: 1,
      });
      expect(dropped.status).toBe('effective');
      expect(dropped.recommendation).toBe('keep');
      expect(dropped.verdictReason).toContain('降至 1 次');

      const readNoRecur = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 3,
        observedSessions: 2,
        handbookReadCount: 2,
        afterRecurrenceCount: 0,
      });
      expect(readNoRecur.status).toBe('effective');
      expect(readNoRecur.verdictReason).toContain('查阅 2 次');
    });

    it('marks rule as unnecessary after 14+ days and 5+ sessions with zero reads and zero recurrences', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 15,
        observedSessions: 6,
        handbookReadCount: 0,
        beforeRecurrenceCount: 0,
        afterRecurrenceCount: 0,
      });
      expect(res.status).toBe('unnecessary');
      expect(res.recommendation).toBe('disable');
    });

    it('marks rule as observing otherwise', () => {
      const res = evaluateDistilledActiveRule({
        level: 'L1_RULE',
        activeDays: 5,
        observedSessions: 2,
        handbookReadCount: 0,
      });
      expect(res.status).toBe('observing');
      expect(res.recommendation).toBe('keep');
    });
  });

  describe('L2_SKILL (script)', () => {
    it('evaluates effective, unnecessary, and observing states for L2 scripts', () => {
      const eff = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 4,
        observedSessions: 3,
        scriptRunCount: 2,
      });
      expect(eff.ruleKind).toBe('script');
      expect(eff.totalHits).toBe(2);
      expect(eff.status).toBe('effective');
      expect(eff.recommendation).toBe('keep');

      const unnec = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 20,
        observedSessions: 10,
        scriptRunCount: 0,
      });
      expect(unnec.status).toBe('unnecessary');
      expect(unnec.recommendation).toBe('disable');
      expect(unnec.recommendationLabel).toBe('建议停用归档');
      expect(unnec.verdictReason).toContain('建议停用或归档');
      expect(unnec.verdictReason).toContain('不降级为占上下文的文字备忘');

      const obs = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 3,
        observedSessions: 2,
        scriptRunCount: 0,
      });
      expect(obs.status).toBe('observing');
      expect(obs.recommendation).toBe('keep');

      // Bypass >= 2 and > totalHits suggests upgrading to L3 delivery gate when eligible
      const bypassed = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 7,
        observedSessions: 6,
        scriptRunCount: 1,
        bypassCount: 3,
      });
      expect(bypassed.status).toBe('violated');
      expect(bypassed.statusLabel).toBe('多次被绕过');
      expect(bypassed.recommendation).toBe('upgrade_to_l3');
      expect(bypassed.recommendationLabel).toBe('建议设为必跑验收');
      expect(bypassed.verdictReason).toContain('绕过 3 次');
      expect(bypassed.verdictReason).toContain('实际调用 1 次');
      expect(bypassed.verdictReason).toContain('建议设为提交前必跑验收');

      // Non-verification skill (deliveryGateEligible: false) does not suggest upgrading to L3 gate
      const bypassedNonVerification = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 7,
        observedSessions: 6,
        scriptRunCount: 1,
        bypassCount: 3,
        deliveryGateEligible: false,
      });
      expect(bypassedNonVerification.status).toBe('observing');
      expect(bypassedNonVerification.statusLabel).toBe('观察中');
      expect(bypassedNonVerification.recommendation).toBe('keep');
      expect(bypassedNonVerification.recommendationLabel).toBe('继续观察');
      expect(bypassedNonVerification.verdictReason).toContain('绕过 3 次');
      expect(bypassedNonVerification.verdictReason).toContain('可继续观察或评估精简停用');

      // Effective with partial bypass notes bypass count while keeping
      const effWithBypass = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 7,
        observedSessions: 6,
        scriptRunCount: 3,
        bypassCount: 2,
      });
      expect(effWithBypass.status).toBe('effective');
      expect(effWithBypass.recommendation).toBe('keep');
      expect(effWithBypass.verdictReason).toContain('绕过 2 次');

      // Delivery gate active with gate blocks or script runs
      const gateActive = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 5,
        observedSessions: 4,
        scriptRunCount: 1,
        deliveryGateEnabled: true,
        gateBlockCount: 2,
      });
      expect(gateActive.status).toBe('effective');
      expect(gateActive.statusLabel).toBe('提交前必检');
      expect(gateActive.recommendation).toBe('keep');
      expect(gateActive.recommendationLabel).toBe('保持必跑验收');
      expect(gateActive.verdictReason).toContain('1 次');
      expect(gateActive.verdictReason).toContain('拦停提醒 2 次');

      // Delivery gate bound with 0 hits & 0 blocks stays observing
      const gateObserving = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 20,
        observedSessions: 10,
        scriptRunCount: 0,
        deliveryGateEnabled: true,
        gateBlockCount: 0,
      });
      expect(gateObserving.status).toBe('observing');
      expect(gateObserving.statusLabel).toBe('提交前守护中');
      expect(gateObserving.recommendation).toBe('keep');
      expect(gateObserving.recommendationLabel).toBe('保持必跑验收');

      // Delivery gate with 0 hits & >= 5 gate blocks must be flagged as noisy (never green/effective)
      const gateNoisyAt5 = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 10,
        observedSessions: 6,
        scriptRunCount: 0,
        deliveryGateEnabled: true,
        gateBlockCount: 5,
      });
      expect(gateNoisyAt5.ruleKind).toBe('script');
      expect(gateNoisyAt5.status).toBe('noisy');
      expect(gateNoisyAt5.statusLabel).toBe('零调用高频告警');
      expect(gateNoisyAt5.recommendation).toBe('disable');
      expect(gateNoisyAt5.recommendationLabel).toBe('建议停用或改纯命令');
      expect(gateNoisyAt5.totalHits).toBe(0);
      expect(gateNoisyAt5.verdictReason).toContain('实际调用 0 次');
      expect(gateNoisyAt5.verdictReason).toContain('拦停提醒 5 次');

      const gateNoisyAt75 = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 14,
        observedSessions: 12,
        scriptRunCount: 0,
        deliveryGateEnabled: true,
        gateBlockCount: 75,
      });
      expect(gateNoisyAt75.status).toBe('noisy');
      expect(gateNoisyAt75.statusLabel).toBe('零调用高频告警');
      expect(gateNoisyAt75.recommendation).toBe('disable');
      expect(gateNoisyAt75.totalHits).toBe(0);
      expect(gateNoisyAt75.verdictReason).toContain('拦停提醒 75 次');

      // Delivery gate with 0 < gateBlockCount < 5 stays effective
      const gateLowBlocks = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 5,
        observedSessions: 4,
        scriptRunCount: 0,
        deliveryGateEnabled: true,
        gateBlockCount: 4,
      });
      expect(gateLowBlocks.status).toBe('effective');
      expect(gateLowBlocks.recommendation).toBe('keep');

      // Delivery gate with actual script runs stays effective even if gateBlockCount >= 5
      const gateEffectiveWithRuns = evaluateDistilledActiveRule({
        level: 'L2_SKILL',
        activeDays: 10,
        observedSessions: 6,
        scriptRunCount: 2,
        deliveryGateEnabled: true,
        gateBlockCount: 6,
      });
      expect(gateEffectiveWithRuns.status).toBe('effective');
      expect(gateEffectiveWithRuns.statusLabel).toBe('提交前必检');
      expect(gateEffectiveWithRuns.recommendation).toBe('keep');
      expect(gateEffectiveWithRuns.totalHits).toBe(2);
    });
  });

  describe('buildDistilledObservabilitySummary', () => {
    it('aggregates active rule counts and 30-day audit events accurately', () => {
      const nowMs = 1_800_000_000_000;
      const baseItem = {
        scope: 'project' as const,
        projectName: 'demo',
        adoptedAt: nowMs - 10 * 86_400_000,
        activeDays: 10,
        targetPaths: ['~/.vigil/projects/demo/rules.json'],
        ruleIds: ['r1'],
        contentPreview: 'preview',
        denyCount: 0,
        confirmCount: 0,
        overrideAllowCount: 0,
        warnCount: 0,
        violationCount: 0,
        handbookReadCount: 0,
        observedSessions: 6,
      };

      const activeRules: DistilledActiveRuleItem[] = [
        {
          ...baseItem,
          assetId: 'a1',
          title: 'Effective rule',
          ruleKind: 'hard_guard',
          level: 'L3_HOOK',
          status: 'effective',
          statusLabel: '生效中',
          verdictReason: 'ok',
          recommendation: 'keep',
          recommendationLabel: '继续保留',
          totalHits: 3,
          denyCount: 3,
        },
        {
          ...baseItem,
          assetId: 'a2',
          title: 'Noisy rule',
          ruleKind: 'hard_guard',
          level: 'L3_HOOK',
          status: 'noisy',
          statusLabel: '误伤偏多',
          verdictReason: 'noisy',
          recommendation: 'narrow',
          recommendationLabel: '建议收窄或关闭',
          totalHits: 4,
          overrideAllowCount: 3,
        },
        {
          ...baseItem,
          assetId: 'a3',
          title: 'Violated rule',
          ruleKind: 'soft_rule',
          level: 'L1_RULE',
          status: 'violated',
          statusLabel: '多次未遵守',
          verdictReason: 'violated',
          recommendation: 'upgrade_to_l3',
          recommendationLabel: '建议转为硬门禁',
          totalHits: 2,
          violationCount: 2,
        },
        {
          ...baseItem,
          assetId: 'a4',
          title: 'Unnecessary rule',
          ruleKind: 'script',
          level: 'L2_SKILL',
          status: 'unnecessary',
          statusLabel: '长期未命中',
          verdictReason: 'unused',
          recommendation: 'disable',
          recommendationLabel: '建议停用归档',
          totalHits: 0,
          skillSlug: 'verify-flow',
          fileScopes: ['src/**'],
          deliveryGateEnabled: false,
          bypassCount: 0,
          gateBlockCount: 0,
        },
        {
          ...baseItem,
          assetId: 'a5',
          title: 'Observing rule',
          ruleKind: 'soft_rule',
          level: 'L1_RULE',
          status: 'observing',
          statusLabel: '观察中',
          verdictReason: 'observing',
          recommendation: 'keep',
          recommendationLabel: '继续观察',
          totalHits: 0,
        },
      ];

      const auditRecords: DistilledRuleAuditRecord[] = [
        {
          id: 'e1',
          ts: nowMs - 1_000,
          assetId: 'a1',
          ruleTitle: 'Effective rule',
          ruleKind: 'hard_guard',
          outcome: 'blocked',
          agentType: 'claude',
          projectName: 'demo',
        },
        {
          id: 'e2',
          ts: nowMs - 29 * 86_400_000,
          assetId: 'a2',
          ruleTitle: 'Noisy rule',
          ruleKind: 'hard_guard',
          outcome: 'override_allow',
          agentType: 'codex',
          projectName: 'demo',
        },
        {
          id: 'e3',
          ts: nowMs - 31 * 86_400_000, // older than 30 days
          assetId: 'a3',
          ruleTitle: 'Violated rule',
          ruleKind: 'soft_rule',
          outcome: 'rule_violated',
          agentType: 'claude',
          projectName: 'demo',
        },
        {
          id: 'e4',
          ts: nowMs - 500,
          assetId: 'a4',
          ruleTitle: 'Skill bypass',
          ruleKind: 'script',
          outcome: 'skill_bypass',
          agentType: 'codex',
          projectName: 'demo',
        },
      ];

      const summary = buildDistilledObservabilitySummary(activeRules, auditRecords, nowMs);
      expect(summary).toEqual({
        totalActive: 5,
        hitRuleCount: 3,
        effectiveCount: 1,
        attentionCount: 3,
        unnecessaryCount: 1,
        totalAuditEvents30d: 3,
      });
    });

    it('never emits legacy L1/L2/L3 or downgrade_to_l1 jargon in user-facing labels', () => {
      const cases = [
        evaluateDistilledActiveRule({
          level: 'L1_RULE',
          activeDays: 10,
          observedSessions: 5,
          violationCount: 2,
        }),
        evaluateDistilledActiveRule({
          level: 'L1_RULE',
          activeDays: 5,
          observedSessions: 3,
          handbookReadCount: 2,
        }),
        evaluateDistilledActiveRule({
          level: 'L2_SKILL',
          activeDays: 20,
          observedSessions: 10,
          scriptRunCount: 0,
        }),
        evaluateDistilledActiveRule({
          level: 'L2_SKILL',
          activeDays: 10,
          observedSessions: 6,
          scriptRunCount: 1,
          bypassCount: 3,
          deliveryGateEligible: false,
        }),
        evaluateDistilledActiveRule({
          level: 'L2_SKILL',
          activeDays: 10,
          observedSessions: 6,
          scriptRunCount: 2,
        }),
      ];

      for (const evaluation of cases) {
        expect(evaluation.recommendation).not.toBe('downgrade_to_l1');
        const text = `${evaluation.statusLabel} ${evaluation.recommendationLabel} ${evaluation.verdictReason}`;
        expect(text).not.toMatch(/\bL[123]\b|口头规矩|文字规矩|此技能/);
      }
    });
  });

  describe('confirm rule allow handling', () => {
    it('excludes confirm-rule allow hits from falsePositiveCount and emits confirmed outcome', () => {
      const tempRoot = mkdtempSync(join(tmpdir(), 'vigil-obs-confirm-'));
      const policyDir = join(tempRoot, '.agentpulse');
      mkdirSync(policyDir, { recursive: true });
      const policyPath = join(policyDir, 'rules.json');
      writeFileSync(
        policyPath,
        JSON.stringify({
          commandGuards: [
            {
              id: 'guard-push-prompt',
              assetId: 'asset-push-gate',
              pattern: 'git\\s+push',
              action: 'confirm',
              enabled: true,
            },
            {
              id: 'guard-deny-rm',
              assetId: 'asset-deny-rm',
              pattern: 'rm\\s+-rf',
              action: 'deny',
              enabled: true,
            },
          ],
        }),
        'utf8',
      );

      const db = new DatabaseSync(':memory:');
      try {
        const nowMs = Date.now();
        db.exec(`
          CREATE TABLE assets (
            asset_id TEXT PRIMARY KEY,
            level TEXT,
            scope TEXT,
            project_key TEXT,
            title TEXT,
            status TEXT,
            target_paths_json TEXT,
            violation_count INTEGER,
            last_hit_at INTEGER,
            created_at INTEGER,
            adopted_at INTEGER,
            final_content TEXT,
            meta_json TEXT
          );
          CREATE TABLE policy_hits (
            hit_id TEXT PRIMARY KEY,
            timestamp INTEGER,
            agent TEXT,
            project_key TEXT,
            rule_id TEXT,
            rule_kind TEXT,
            decision TEXT,
            tool_name TEXT,
            target TEXT,
            asset_id TEXT
          );
        `);

        const pathsJson = JSON.stringify([policyPath]);
        db.prepare(
          `INSERT INTO assets VALUES (?, 'L3_HOOK', 'global', NULL, ?, 'active', ?, 0, ?, ?, ?, ?, NULL)`,
        ).run(
          'asset-push-gate',
          'Confirm git push',
          pathsJson,
          nowMs - 1000,
          nowMs - 86_400_000,
          nowMs - 86_400_000,
          JSON.stringify({
            kind: 'commandGuard',
            rule: { id: 'guard-push-prompt', pattern: 'git\\s+push', action: 'confirm' },
          }),
        );
        db.prepare(
          `INSERT INTO assets VALUES (?, 'L3_HOOK', 'global', NULL, ?, 'active', ?, 0, ?, ?, ?, ?, NULL)`,
        ).run(
          'asset-deny-rm',
          'Deny rm -rf',
          pathsJson,
          nowMs - 1000,
          nowMs - 86_400_000,
          nowMs - 86_400_000,
          JSON.stringify({
            kind: 'commandGuard',
            rule: { id: 'guard-deny-rm', pattern: 'rm\\s+-rf', action: 'deny' },
          }),
        );

        const insertHit = db.prepare(
          `INSERT INTO policy_hits VALUES (?, ?, 'claude', 'demo', ?, 'command_guard', ?, 'run_command', 'cmd', ?)`,
        );
        insertHit.run('h1', nowMs - 3000, 'guard-push-prompt', 'allow', 'asset-push-gate');
        insertHit.run('h2', nowMs - 2000, 'guard-push-prompt', 'allow', 'asset-push-gate');
        insertHit.run('h3', nowMs - 1500, 'guard-deny-rm', 'allow', 'asset-deny-rm');
        insertHit.run('h4', nowMs - 1000, 'guard-deny-rm', 'allow', 'asset-deny-rm');

        const pathCtx = { homeDir: tempRoot, pathOpts: { homeDir: tempRoot } };
        const legacyAssets = loadLegacyActiveAssets(db, new Map(), pathCtx);
        const confirmAsset = legacyAssets.find((a) => a.assetId === 'asset-push-gate')!;
        const denyAsset = legacyAssets.find((a) => a.assetId === 'asset-deny-rm')!;
        expect(confirmAsset.triggerCount).toBe(2);
        expect(confirmAsset.manualAllowCount).toBe(0);
        expect(confirmAsset.falsePositiveCount).toBe(0);
        expect(denyAsset.triggerCount).toBe(2);
        expect(denyAsset.manualAllowCount).toBe(2);
        expect(denyAsset.falsePositiveCount).toBe(2);

        const findings = auditLegacyActiveAssets(legacyAssets, [], nowMs);
        expect(
          findings.some(
            (f) => f.assetId === 'asset-push-gate' && f.code === 'high_false_positive',
          ),
        ).toBe(false);
        expect(
          findings.some(
            (f) => f.assetId === 'asset-deny-rm' && f.code === 'high_false_positive',
          ),
        ).toBe(true);

        const obs = buildDistilledObservabilitySnapshot(pathCtx, db, new Map(), nowMs);
        const confirmAudits = obs.auditRecords.filter((r) => r.assetId === 'asset-push-gate');
        const denyAudits = obs.auditRecords.filter((r) => r.assetId === 'asset-deny-rm');
        expect(confirmAudits.length).toBe(2);
        expect(confirmAudits.every((r) => r.outcome === 'confirmed')).toBe(true);
        expect(denyAudits.length).toBe(2);
        expect(denyAudits.every((r) => r.outcome === 'override_allow')).toBe(true);
      } finally {
        db.close();
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  });
});
