import { describe, expect, it } from 'vitest';

import {
  evaluateCommandGuards,
  POLICY_SCHEMA_VERSION,
  type AgentPulsePolicy,
  type CommandGuardRule,
} from '../../packages/policy/src/index.js';

const MERGE_TO_MASTER_PATTERN =
  String.raw`\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b`;

const BALANCED_GUARDRAIL_RULES: readonly CommandGuardRule[] = [
  {
    id: 'vigil-preset-deny-force-push',
    pattern: String.raw`\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|-f\b)`,
    action: 'deny',
    reason: '禁止 git push -f / --force 覆盖远端历史',
    enabled: true,
  },
  {
    id: 'vigil-preset-confirm-merge-to-master',
    pattern: MERGE_TO_MASTER_PATTERN,
    action: 'confirm',
    reason: '禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行',
    enabled: true,
  },
  {
    id: 'vigil-preset-confirm-git-push',
    pattern: String.raw`\bgit\s+push\b`,
    action: 'confirm',
    reason: '推送代码到远程仓库前需人工确认',
    enabled: true,
  },
  {
    id: 'vigil-preset-confirm-destructive-git',
    pattern: String.raw`\bgit\s+(?:reset\s+--hard\b|clean\s+-[^\n]*f|checkout\s+--\s+\.)`,
    action: 'confirm',
    reason: 'git reset --hard / git clean -f 会丢失未提交改动，需人工确认',
    enabled: true,
  },
  {
    id: 'vigil-preset-confirm-release-deploy',
    pattern: String.raw`\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\s+--prod|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)`,
    action: 'confirm',
    reason: '触发发版、发布或线上变更前需人工确认',
    enabled: true,
  },
];

function makePolicy(commandGuards: readonly CommandGuardRule[]): AgentPulsePolicy {
  return {
    version: POLICY_SCHEMA_VERSION,
    commandGuards,
    codeRules: [],
    deliveryContracts: [],
  };
}

describe('BalancedGuardrailPack command guard presets', () => {
  it('compiles all 5 BalancedGuardrailPack patterns cleanly in Unicode RegExp mode', () => {
    expect(BALANCED_GUARDRAIL_RULES).toHaveLength(5);
    for (const rule of BALANCED_GUARDRAIL_RULES) {
      expect(() => new RegExp(rule.pattern, 'u')).not.toThrow();
    }
  });

  it('matches and excludes expected commands for vigil-preset-confirm-merge-to-master', () => {
    const mergeRule = BALANCED_GUARDRAIL_RULES[1]!;
    expect(mergeRule.id).toBe('vigil-preset-confirm-merge-to-master');
    const standalonePolicy = makePolicy([mergeRule]);

    const mustMatch = [
      'git push origin feature/login:master',
      'git push origin dev:master',
      'git push origin HEAD:master',
      'git push origin feat/auth:refs/heads/master',
      'git push -u origin fix/123:main',
      'git push origin +dev:origin/master',
      'git push origin dev:master && echo done',
      'git merge feature/login',
      'git merge dev',
      'git merge --no-ff origin/dev',
      'git merge --squash fix/crash',
      'git merge -m "merge dev" feature/pay',
      'git checkout master && git merge feature/login',
      'git -C /tmp/repo merge dev',
      'gh pr merge 42',
      'gh pr merge --squash --delete-branch',
      'glab mr merge 12',
    ];

    for (const command of mustMatch) {
      const hit = evaluateCommandGuards(command, standalonePolicy);
      expect(hit?.rule.id, `Expected match for: ${command}`).toBe(
        'vigil-preset-confirm-merge-to-master',
      );
      expect(hit?.rule.action, `Expected confirm action for: ${command}`).toBe('confirm');
    }

    const mustNotMatch = [
      'git push origin master:master',
      'git push origin main:main',
      'git push origin refs/heads/master:refs/heads/master',
      'git push origin feature/login',
      'git push origin feature/login:feature/login',
      'git push origin dev:master-backup',
      'git merge origin/master',
      'git merge master',
      'git merge main',
      'git merge origin/main',
      'git merge upstream/master',
      'git merge --no-ff origin/master',
      'git merge -m "sync master" origin/master',
      'git merge --abort',
      'git merge --continue',
      'git merge --quit',
      'git merge-base HEAD origin/master',
    ];

    for (const command of mustNotMatch) {
      expect(
        evaluateCommandGuards(command, standalonePolicy),
        `Expected NO match for: ${command}`,
      ).toBeUndefined();
    }
  });

  it('enforces priority order across the full 5-rule BalancedGuardrailPack', () => {
    const fullPolicy = makePolicy(BALANCED_GUARDRAIL_RULES);

    const forcePushHit = evaluateCommandGuards('git push --force origin dev:master', fullPolicy);
    expect(forcePushHit?.rule.id).toBe('vigil-preset-deny-force-push');
    expect(forcePushHit?.rule.action).toBe('deny');

    const mergePushHit = evaluateCommandGuards('git push origin dev:master', fullPolicy);
    expect(mergePushHit?.rule.id).toBe('vigil-preset-confirm-merge-to-master');
    expect(mergePushHit?.rule.action).toBe('confirm');

    const featurePushHit = evaluateCommandGuards('git push origin feature/foo', fullPolicy);
    expect(featurePushHit?.rule.id).toBe('vigil-preset-confirm-git-push');
    expect(featurePushHit?.rule.action).toBe('confirm');

    const mergeFeatureHit = evaluateCommandGuards('git merge feature/foo', fullPolicy);
    expect(mergeFeatureHit?.rule.id).toBe('vigil-preset-confirm-merge-to-master');
    expect(mergeFeatureHit?.rule.action).toBe('confirm');

    expect(evaluateCommandGuards('git merge origin/master', fullPolicy)).toBeUndefined();
  });
});
