import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DistillPolicyStore } from '../../src/adapters/smartflow/distill-policy-store.js';
import {
  ALL_ATOM_DETECTOR_IDS,
  DEFAULT_DISTILL_POLICY_CONFIG,
  buildDeterministicSkillGuide,
  classifyWorkflowSkillAction,
  inferWorkflowFileScope,
  matchWorkflowTrapPlaybooks,
  mergeOverlappingWorkflowCandidates,
  normalizeDistillPolicyConfig,
  qualifyWorkflowSkillSteps,
  stripDisplayPipeTail,
} from '../../src/domain/distillation/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('workflow-skill-qualifier (L2 Skill 6th atom)', () => {
  const baseCwd = '/Users/dev/work/demo-app';

  it('rejects candidates matching dismissedMemories (case-insensitive & trimmed)', () => {
    const res = qualifyWorkflowSkillSteps({
      steps: [{ command: 'npm run typecheck' }, { command: 'npx vitest run' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 3,
      totalOccurrences: 4,
      strictness: 'strict',
      fingerprint: 'signal:workflow:demo-app:wf-hash-1',
      dismissedMemories: [
        {
          fingerprint: '  SIGNAL:WORKFLOW:DEMO-APP:WF-HASH-1  ',
          detectorId: 'workflow_skill',
          reason: 'low_value',
          dismissedAt: 1_760_000_000_000,
        },
      ],
    });
    expect(res.accepted).toBe(false);
    expect(res.rejectReasonCode).toBe('dismissed_memory');

    // Bare fingerprint match & undefined detectorId (e.g. from disableActiveAsset) also rejected
    const bareMatch = qualifyWorkflowSkillSteps({
      steps: [{ command: 'npm run typecheck' }, { command: 'npx vitest run' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 3,
      totalOccurrences: 4,
      strictness: 'strict',
      fingerprint: 'signal:workflow:demo-app:wf-hash-2',
      dismissedMemories: [
        {
          fingerprint: 'wf-hash-2',
          reason: 'other',
          dismissedAt: 1_760_000_000_000,
        },
      ],
    });
    expect(bareMatch.accepted).toBe(false);
    expect(bareMatch.rejectReasonCode).toBe('dismissed_memory');
  });

  it('enforces strict vs standard recurrence thresholds', () => {
    const strictReject = qualifyWorkflowSkillSteps({
      steps: [{ command: 'npm run typecheck' }, { command: 'npx vitest run' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 1,
      totalOccurrences: 5,
      strictness: 'strict',
      fingerprint: 'wf-rec-1',
    });
    expect(strictReject.accepted).toBe(false);
    expect(strictReject.rejectReasonCode).toBe('insufficient_recurrence');

    const standardPass = qualifyWorkflowSkillSteps({
      steps: [{ command: 'npm run typecheck' }, { command: 'npx vitest run' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 1,
      totalOccurrences: 2,
      strictness: 'standard',
      fingerprint: 'wf-rec-1',
    });
    expect(standardPass.accepted).toBe(true);

    const standardReject = qualifyWorkflowSkillSteps({
      steps: [{ command: 'npm run typecheck' }, { command: 'npx vitest run' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 1,
      totalOccurrences: 1,
      strictness: 'standard',
      fingerprint: 'wf-rec-1',
    });
    expect(standardReject.accepted).toBe(false);
    expect(standardReject.rejectReasonCode).toBe('insufficient_recurrence');
  });

  it('cleans repo-root cd prefixes, preserves relative subdirs, skips read-only steps, and dedups full sequence', () => {
    const res = qualifyWorkflowSkillSteps({
      steps: [
        { command: 'ls -la' },
        { command: `cd "${baseCwd}" && npm   run   typecheck` },
        { command: 'git status' },
        { command: `cd ${baseCwd}/macos && swift test` },
        { command: 'true' },
        { command: 'NPM RUN TYPECHECK' },
        { command: 'cd web-client && npm run build' },
      ],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 3,
      strictness: 'strict',
      fingerprint: 'wf-clean-1',
    });

    expect(res.accepted).toBe(true);
    expect(res.steps.map((s) => s.command)).toEqual([
      'npm run typecheck',
      'cd macos && swift test',
      'cd web-client && npm run build',
    ]);
  });

  it('reduces project-internal absolute file paths to repo-relative paths', () => {
    const res = qualifyWorkflowSkillSteps({
      steps: [
        { command: `bash ${baseCwd}/scripts/verify.sh` },
        { command: 'npx vitest run' },
      ],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-rel-path',
    });
    expect(res.accepted).toBe(true);
    expect(res.steps.map((s) => s.command)).toEqual([
      'bash ./scripts/verify.sh',
      'npx vitest run',
    ]);
  });

  it('rejects unresolved skeleton placeholders', () => {
    for (const badCmd of [
      'mcak release <VER>',
      'git commit -m <STR>',
      'rm -f <PATH:.db>',
      'curl -s <URL>',
    ]) {
      const res = qualifyWorkflowSkillSteps({
        steps: [{ command: badCmd }, { command: 'npx vitest run' }],
        projectName: 'demo-app',
        projectCwd: baseCwd,
        distinctSessionCount: 3,
        totalOccurrences: 3,
        strictness: 'strict',
        fingerprint: 'wf-placeholder',
      });
      expect(res.accepted).toBe(false);
      expect(res.rejectReasonCode).toBe('unresolved_placeholder');
    }
  });

  it('rejects unsafe or generic git write commands, external releases, destructive rm -rf, and sudo', () => {
    for (const unsafeCmd of [
      'git add .',
      'git commit -m "chore: save"',
      'git push origin main',
      'git reset --hard HEAD~1',
      'git rebase main',
      'git checkout -b feature/demo',
      'git switch -c feature/demo',
      'git clean -fd',
      'git tag v1.2.3',
      'git merge main',
      'git cherry-pick abc1234',
      'mcak release 0.1.5',
      'npm publish',
      'pnpm publish',
      'yarn publish',
      'gh release create v0.1.5',
      'docker push ghcr.io/demo/app:latest',
      'kubectl apply -f deploy.yaml',
      'kubectl delete pod demo',
      'terraform apply -auto-approve',
      'terraform destroy',
      'helm upgrade app ./chart',
      'helm install app ./chart',
      'rm -rf ./dist',
      'sudo npm run build',
    ]) {
      const res = qualifyWorkflowSkillSteps({
        steps: [{ command: 'npm run build' }, { command: unsafeCmd }],
        projectName: 'demo-app',
        projectCwd: baseCwd,
        distinctSessionCount: 3,
        totalOccurrences: 3,
        strictness: 'strict',
        fingerprint: 'wf-unsafe',
      });
      expect(res.accepted).toBe(false);
      expect(res.rejectReasonCode).toBe('unsafe_or_generic_git_workflow');
    }
  });

  it('rejects ephemeral scripts, inline evals, heredocs, and unreduced personal paths', () => {
    for (const badCmd of [
      'bash /tmp/check.sh',
      'bash /var/folders/aa/bb/run.sh',
      "cat <<'EOF' > notes.txt",
      'python3 -c "print(123)"',
      'node -e "console.log(1)"',
      'bash /Users/someone/other-repo/scripts/build.sh',
      'bash /home/alice/core-pkg/run.sh',
    ]) {
      const res = qualifyWorkflowSkillSteps({
        steps: [{ command: badCmd }, { command: 'npx vitest run' }],
        projectName: 'demo-app',
        projectCwd: baseCwd,
        distinctSessionCount: 2,
        totalOccurrences: 2,
        strictness: 'strict',
        fingerprint: 'wf-ephemeral',
      });
      expect(res.accepted).toBe(false);
      expect(res.rejectReasonCode).toBe('ephemeral_or_hardcoded_step');
    }
  });

  it('enforces step count bounds [2, 6] and requires at least 1 high-value action', () => {
    const tooFew = qualifyWorkflowSkillSteps({
      steps: [{ command: 'git status' }, { command: 'npx vitest run' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-few',
    });
    expect(tooFew.accepted).toBe(false);
    expect(tooFew.rejectReasonCode).toBe('insufficient_steps');

    const tooMany = qualifyWorkflowSkillSteps({
      steps: [
        { command: 'npm run step1' },
        { command: 'npm run step2' },
        { command: 'npm run step3' },
        { command: 'npm run step4' },
        { command: 'npm run step5' },
        { command: 'npm run step6' },
        { command: 'npm run step7' },
      ],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-many',
    });
    expect(tooMany.accepted).toBe(false);
    expect(tooMany.rejectReasonCode).toBe('too_many_steps');

    const lowValue = qualifyWorkflowSkillSteps({
      steps: [{ command: 'mkdir -p dist' }, { command: 'cp README.md dist/README.md' }],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-low',
    });
    expect(lowValue.accepted).toBe(false);
    expect(lowValue.rejectReasonCode).toBe('no_high_value_action');

    const highValueDiverse = qualifyWorkflowSkillSteps({
      steps: [
        { command: 'cargo build' },
        { command: 'go test ./...' },
      ],
      projectName: 'core-pkg',
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-diverse',
    });
    expect(highValueDiverse.accepted).toBe(true);

    const twoStepMixedNoise = qualifyWorkflowSkillSteps({
      steps: [
        { command: 'mkdir -p out' },
        { command: 'npm run build' },
      ],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-2step-mixed',
    });
    expect(twoStepMixedNoise.accepted).toBe(false);
    expect(twoStepMixedNoise.rejectReasonCode).toBe('two_step_requires_both_high_value');

    const threeStepWithOneHighValue = qualifyWorkflowSkillSteps({
      steps: [
        { command: 'mkdir -p out' },
        { command: 'npm run build' },
        { command: 'cp dist/index.js out/index.js' },
      ],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 2,
      strictness: 'strict',
      fingerprint: 'wf-3step-one-hv',
    });
    expect(threeStepWithOneHighValue.accepted).toBe(true);
  });

  it('buildDeterministicSkillGuide produces project-scoped Chinese guide and matching stepDescriptions', () => {
    const steps = [
      { command: 'npm run check:purity' },
      { command: 'bash scripts/check-architecture.sh' },
      { command: 'npx vitest run' },
      { command: 'cd macos && swift test' },
      { command: 'mcak dev --no-restart' },
    ];
    const guide = buildDeterministicSkillGuide({
      projectName: 'Vigil',
      actionLabel: '架构与测试回归',
      steps,
    });

    expect(guide.description).toContain('仅在 Vigil 仓库触发');
    expect(guide.description).toContain('架构与测试回归');
    expect(guide.description).toContain('npm run check:purity');
    expect(guide.description).toContain('5 步流程');
    expect(guide.triggerHint).toContain('Vigil');
    expect(guide.triggerHint).toContain('1)');
    expect(guide.triggerHint).toContain('2)');
    expect(guide.stepDescriptions).toHaveLength(steps.length);
    expect(guide.stepDescriptions[0]).toContain('纯净度');
    expect(guide.stepDescriptions[1]).toContain('架构');
    expect(guide.stepDescriptions[2]).toContain('Vitest');
    expect(guide.stepDescriptions[3]).toContain('Swift');
    expect(guide.stepDescriptions[4]).toContain('mcak');
    expect(guide.failureHint).toContain('set -euo pipefail');
    expect(guide.failureHint).toContain('--dry-run');
  });

  it('stripDisplayPipeTail removes terminal truncation pipes while preserving semantic pipes', () => {
    expect(stripDisplayPipeTail('npm run typecheck 2>&1 | tail -6')).toBe('npm run typecheck');
    expect(stripDisplayPipeTail('npx vitest run 2>&1 | tail -n 20  ')).toBe('npx vitest run');
    expect(stripDisplayPipeTail('swift test | tail -n +1')).toBe('swift test');
    expect(stripDisplayPipeTail('npm run build | head -30')).toBe('npm run build');
    expect(stripDisplayPipeTail('npm run lint | head -n 50 2>&1')).toBe('npm run lint');
    expect(stripDisplayPipeTail('npm test 2>&1 | head -20')).toBe('npm test');

    // Preserves semantic pipes
    expect(stripDisplayPipeTail('npm test | grep FAIL')).toBe('npm test | grep FAIL');
    expect(stripDisplayPipeTail("ps aux | awk '{print $1}'")).toBe("ps aux | awk '{print $1}'");
    expect(stripDisplayPipeTail("cat pkg.json | jq '.scripts'")).toBe(
      "cat pkg.json | jq '.scripts'",
    );
    expect(stripDisplayPipeTail('git diff --name-only | xargs ls')).toBe(
      'git diff --name-only | xargs ls',
    );
    expect(stripDisplayPipeTail('git status --short | wc -l')).toBe(
      'git status --short | wc -l',
    );
    // Strips trailing display truncation after semantic pipe without touching semantic pipe
    expect(stripDisplayPipeTail('npm test | grep FAIL 2>&1 | tail -6')).toBe(
      'npm test | grep FAIL',
    );

    // Dedup inside qualifyWorkflowSkillSteps after stripping tail noise
    const res = qualifyWorkflowSkillSteps({
      steps: [
        { command: `cd ${baseCwd} && npm run typecheck 2>&1 | tail -6` },
        { command: 'npm run typecheck | head -n 20' },
        { command: 'npx vitest run 2>&1 | tail -n 15' },
      ],
      projectName: 'demo-app',
      projectCwd: baseCwd,
      distinctSessionCount: 2,
      totalOccurrences: 3,
      strictness: 'strict',
      fingerprint: 'wf-tail-dedup',
    });
    expect(res.accepted).toBe(true);
    expect(res.steps.map((s) => s.command)).toEqual(['npm run typecheck', 'npx vitest run']);
  });

  it('inferWorkflowFileScope normalizes paths, filters noise, handles 2-level roots, and ranks scopes', () => {
    const cwd = '/Users/dev/work/vigil';
    expect(
      inferWorkflowFileScope(
        [
          `${cwd}/packages/smartflow-core/src/a.ts`,
          `${cwd}/packages/smartflow-core/src/b.ts`,
          `${cwd}/packages/smartflow-core/tests/a.test.ts`,
          `${cwd}/macos/Sources/App.swift`,
          `${cwd}/macos/Tests/AppTests.swift`,
          `${cwd}/node_modules/vitest/index.js`,
          `${cwd}/dist/index.js`,
          `${cwd}/.build/debug/Vigil`,
          `${cwd}/.agents/skills/demo/SKILL.md`,
          `${cwd}/package-lock.json`,
          `${cwd}/README.md`,
          '/Users/other/repo/src/outside.ts',
          '../outside/file.ts',
          'scripts/check.sh',
        ],
        cwd,
      ),
    ).toEqual(['packages/smartflow-core/**', 'macos/**']);

    // Root files alone never produce `**`
    expect(inferWorkflowFileScope([`${cwd}/package.json`, `${cwd}/README.md`], cwd)).toEqual([]);

    // 1~2 dirs always kept even if uneven; >=4 dirs capped at 4 when each >= 0.25
    expect(
      inferWorkflowFileScope([
        'src/a.ts',
        'src/b.ts',
        'src/c.ts',
        'src/d.ts',
        'tests/a.test.ts',
      ]),
    ).toEqual(['src/**', 'tests/**']);

    expect(
      inferWorkflowFileScope([
        'apps/cli/a.ts',
        'crates/core/lib.rs',
        'services/api/main.go',
        'scripts/build.sh',
      ]),
    ).toEqual(['apps/cli/**', 'crates/core/**', 'scripts/**', 'services/api/**']);
  });

  it('matchWorkflowTrapPlaybooks extracts tokens, cleans ANSI/newlines, deduplicates, and caps at 3', () => {
    const steps = [
      { command: 'npm run check:purity' },
      { command: 'bash scripts/check-architecture.sh' },
      { command: 'cd macos && swift test' },
      { command: 'npx vitest run' },
    ];
    const longErr = `${'\u001b[31m'}Error:${'\u001b[0m'} Purity check failed\n\tat ${'x'.repeat(140)}`;
    const traps = [
      {
        cmdPrefix: 'npm run check:purity',
        errorSnippet: longErr,
        fixCommand: 'npm run lint:fix',
        detectedAt: 100,
      },
      {
        rawCommand: 'bash ./scripts/check-architecture.sh',
        errorSnippet: 'Cycle detected between adapters and domain',
        fixCommand: 'move shared type to ports',
        detectedAt: 300,
      },
      {
        rawCommand: 'swift test --package-path macos',
        errorSnippet: 'Missing XCTest module on PATH',
        detectedAt: 200,
      },
      {
        rawCommand: 'npx vitest run',
        errorSnippet: 'Missing XCTest module on PATH', // duplicate symptom (lower detectedAt ignored)
        detectedAt: 150,
      },
      {
        rawCommand: 'npx vitest run',
        errorSnippet: 'Timeout waiting for worker',
        detectedAt: 400,
      },
      {
        rawCommand: 'npm run check:purity',
        errorSnippet: '   \n\t  ', // empty after clean -> skipped
        detectedAt: 999,
      },
      {
        rawCommand: 'cargo clippy',
        errorSnippet: 'Unrelated rust warning',
        detectedAt: 999,
      },
    ];

    const hints = matchWorkflowTrapPlaybooks(steps, traps);
    expect(hints).toHaveLength(3);
    expect(hints[0]?.matchedStep).toBe('npx vitest run');
    expect(hints[0]?.symptom).toBe('Timeout waiting for worker');
    expect(hints[1]?.matchedStep).toBe('bash scripts/check-architecture.sh');
    expect(hints[2]?.matchedStep).toBe('cd macos && swift test');

    // Verify ANSI stripping & 120-char truncation on lower-priority match
    const single = matchWorkflowTrapPlaybooks([{ command: 'npm run check:purity' }], [traps[0]!]);
    expect(single).toHaveLength(1);
    expect(single[0]?.symptom).not.toContain('\u001b[');
    expect(single[0]?.symptom).not.toContain('\n');
    expect(single[0]?.symptom.length).toBeLessThanOrEqual(120);
    expect(single[0]?.fixHint).toContain('npm run lint:fix');

    expect(matchWorkflowTrapPlaybooks(steps, [])).toEqual([]);
  });

  it('mergeOverlappingWorkflowCandidates converges glance 3-chain overlap into 4 ordered steps and keeps disjoint chains separate', () => {
    const A = { command: 'npm run check:purity' };
    const B = { command: 'npm run typecheck' };
    const C = { command: 'npx vitest run' };
    const D = { command: 'npm run build' };

    const merged = mergeOverlappingWorkflowCandidates([
      {
        projectKey: 'proj-vigil',
        fingerprint: 'fp-acd',
        steps: [A, C, D],
        sessionIds: ['s1', 's2'],
        totalOccurrences: 3,
        latestAt: 1000,
        fileScopes: ['src/**'],
        trapHints: [{ symptom: 'Purity violation', fixHint: 'Remove fs import', matchedStep: A.command }],
        meta: { id: 'acd' },
      },
      {
        projectKey: 'proj-vigil',
        fingerprint: 'fp-bcd',
        steps: [B, C, D],
        sessionIds: ['s2', 's3'],
        totalOccurrences: 2,
        latestAt: 3000,
        fileScopes: ['tests/**', 'src/**'],
        trapHints: [{ symptom: 'Type error', fixHint: 'Run tsc', matchedStep: B.command }],
        meta: { id: 'bcd' },
      },
      {
        projectKey: 'proj-vigil',
        fingerprint: 'fp-abc',
        steps: [A, B, C],
        sessionIds: ['s4'],
        totalOccurrences: 4,
        latestAt: 2000,
        fileScopes: ['packages/policy/**'],
        meta: { id: 'abc' },
      },
      // Disjoint Swift chain in the same project must NOT merge
      {
        projectKey: 'proj-vigil',
        fingerprint: 'fp-swift',
        steps: [{ command: 'cd macos && swift build' }, { command: 'cd macos && swift test' }],
        sessionIds: ['s5', 's6'],
        totalOccurrences: 2,
        latestAt: 2500,
        fileScopes: ['macos/**'],
        meta: { id: 'swift' },
      },
      // Same steps in another projectKey stay isolated
      {
        projectKey: 'proj-other',
        fingerprint: 'fp-other-abc',
        steps: [A, B, C],
        sessionIds: ['s9'],
        totalOccurrences: 1,
        latestAt: 500,
        meta: { id: 'other' },
      },
    ]);

    expect(merged).toHaveLength(3);
    const tsMerged = merged.find((m) => m.projectKey === 'proj-vigil' && m.steps.length === 4);
    expect(tsMerged).toBeDefined();
    expect(tsMerged?.steps.map((s) => s.command)).toEqual([
      A.command,
      B.command,
      C.command,
      D.command,
    ]);
    expect(tsMerged?.distinctSessionCount).toBe(4);
    expect(tsMerged?.sessionIds).toEqual(['s1', 's2', 's3', 's4']);
    expect(tsMerged?.totalOccurrences).toBe(9);
    expect(tsMerged?.latestAt).toBe(3000);
    expect(tsMerged?.mergedFingerprints).toHaveLength(3);
    expect(tsMerged?.sources).toHaveLength(3);
    expect(tsMerged?.fileScopes).toEqual(['packages/policy/**', 'src/**', 'tests/**']);
    expect(tsMerged?.trapHints).toHaveLength(2);

    const swiftAlone = merged.find((m) => m.fingerprint === 'fp-swift');
    expect(swiftAlone?.steps.map((s) => s.command)).toEqual([
      'cd macos && swift build',
      'cd macos && swift test',
    ]);

    // Inverted order must not merge even with high step overlap
    const inverted = mergeOverlappingWorkflowCandidates([
      {
        projectKey: 'proj-x',
        fingerprint: 'fp-1',
        steps: [A, B, C],
        sessionIds: ['s1'],
        totalOccurrences: 2,
        latestAt: 100,
        meta: 'first',
      },
      {
        projectKey: 'proj-x',
        fingerprint: 'fp-2',
        steps: [C, B, A],
        sessionIds: ['s2'],
        totalOccurrences: 2,
        latestAt: 200,
        meta: 'second',
      },
    ]);
    expect(inverted).toHaveLength(2);
  });

  it('buildDeterministicSkillGuide embeds fileScopes and trapHints when provided', () => {
    const guide = buildDeterministicSkillGuide({
      projectName: 'Vigil',
      actionLabel: 'Swift 构建与测试',
      steps: [{ command: 'cd macos && swift build' }, { command: 'cd macos && swift test' }],
      fileScopes: ['macos/**'],
      trapHints: [
        {
          matchedStep: 'cd macos && swift test',
          symptom: 'Code signing identity missing on local machine',
          fixHint: '先执行 mcak signing init',
        },
      ],
    });

    expect(guide.description).toContain('仅在 Vigil 仓库修改 macos/** 时触发');
    expect(guide.triggerHint).toContain('1) 改动 macos/** 范围文件后');
    expect(guide.failureHint).toContain('set -euo pipefail');
    expect(guide.failureHint).toContain('--dry-run');
    expect(guide.failureHint).toContain('本仓历史真实踩坑参考：');
    expect(guide.failureHint).toContain('1) [cd macos && swift test]');
    expect(guide.failureHint).toContain('Code signing identity missing');
    expect(guide.failureHint).toContain('mcak signing init');
  });

  it('classifies all workflow skill action categories accurately', () => {
    expect(
      classifyWorkflowSkillAction([
        { command: 'bash scripts/check-architecture.sh' },
        { command: 'npx vitest run' },
      ]),
    ).toEqual({ tag: 'arch-test-flow', label: '架构与测试回归' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'bash scripts/check-architecture.sh' },
        { command: 'npm run typecheck' },
      ]),
    ).toEqual({ tag: 'arch-check', label: '架构校验' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'mcak dev --no-restart' },
        { command: 'swift test' },
      ]),
    ).toEqual({ tag: 'mcak-flow', label: 'App 构建与签名' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'swift build' },
        { command: 'swift test' },
      ]),
    ).toEqual({ tag: 'swift-verify', label: 'Swift 构建与测试' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'xcodebuild -scheme DemoApp build' },
        { command: 'bash ./scripts/package.sh' },
      ]),
    ).toEqual({ tag: 'xcode-build', label: 'Xcode 编译' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'npm run check:purity' },
        { command: 'npm run build' },
      ]),
    ).toEqual({ tag: 'pkg-verify-flow', label: '构建与质量回归' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'npm run check:purity' },
        { command: 'npm run typecheck' },
      ]),
    ).toEqual({ tag: 'purity-check', label: '纯净度校验' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'npm run typecheck' },
        { command: 'npx vitest run' },
      ]),
    ).toEqual({ tag: 'test-verify', label: '自动化测试回归' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'node probes/check-a.mjs' },
        { command: 'node probes/check-b.mjs' },
      ]),
    ).toEqual({ tag: 'probe-suite', label: '探针回归校验' });

    expect(
      classifyWorkflowSkillAction([
        { command: 'node scripts/a.mjs' },
        { command: 'node scripts/b.mjs' },
      ]),
    ).toEqual({ tag: 'probe-suite', label: '探针回归校验' });

    expect(
      classifyWorkflowSkillAction([
        { command: './mvnw test' },
        { command: './gradlew check' },
      ]),
    ).toEqual({ tag: 'jvm-verify', label: '构建与单测校验' });

    expect(
      classifyWorkflowSkillAction([
        { command: './scripts/prepare.sh' },
        { command: 'make bundle' },
      ]),
    ).toEqual({ tag: 'script-flow', label: '多步脚本工作流' });
  });
});

describe('6th atom policy defaults, normalization, and lossless migration', () => {
  it('disables workflow_skill and autoL2ScriptsEnabled by default and keeps them synchronized', () => {
    expect(ALL_ATOM_DETECTOR_IDS).toContain('workflow_skill');
    expect(ALL_ATOM_DETECTOR_IDS).toHaveLength(6);
    expect(DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.workflow_skill).toBe(false);
    expect(DEFAULT_DISTILL_POLICY_CONFIG.autoL2ScriptsEnabled).toBe(false);

    const onlyDetectorTrue = normalizeDistillPolicyConfig({
      enabledDetectors: {
        ...DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors,
        workflow_skill: true,
      },
    });
    expect(onlyDetectorTrue.enabledDetectors.workflow_skill).toBe(true);
    expect(onlyDetectorTrue.autoL2ScriptsEnabled).toBe(true);

    const onlyAutoTrue = normalizeDistillPolicyConfig({
      autoL2ScriptsEnabled: true,
    });
    expect(onlyAutoTrue.enabledDetectors.workflow_skill).toBe(true);
    expect(onlyAutoTrue.autoL2ScriptsEnabled).toBe(true);

    const conflictExplicit = normalizeDistillPolicyConfig({
      enabledDetectors: {
        ...DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors,
        workflow_skill: false,
      },
      autoL2ScriptsEnabled: true,
    });
    expect(conflictExplicit.enabledDetectors.workflow_skill).toBe(false);
    expect(conflictExplicit.autoL2ScriptsEnabled).toBe(true);
  });

  it('losslessly migrates legacy distill-policy.json once to disable workflow_skill and respects user opt-in afterwards', () => {
    const root = mkdtempSync(join(tmpdir(), 'vigil-wf-migrate-'));
    tempDirs.push(root);
    const agentpulseDir = join(root, '.agentpulse');
    mkdirSync(agentpulseDir, { recursive: true });
    const policyFile = join(agentpulseDir, 'distill-policy.json');

    // Old persisted file with previous workflowSkillDefaultMigrated: true and autoL2ScriptsEnabled: true
    writeFileSync(
      policyFile,
      JSON.stringify({
        policy: {
          engineVersion: 2,
          strictness: 'strict',
          enabledDetectors: {
            approval_reject_exact: true,
            wave_rollback_context: true,
            real_env_trap: true,
            l1_violation_upgrade: true,
            semantic_correction: true,
            workflow_skill: true,
          },
          liveStripEnabled: true,
          idleSemanticBudgetPerDay: 0,
          autoDeliveryContractsEnabled: false,
          autoL2ScriptsEnabled: true,
        },
        manualDefaultMigrated: true,
        workflowSkillDefaultMigrated: true,
        migrationNoticeDismissed: true,
        migrationFilteredCount: 0,
        migrationPreservedActiveCount: 0,
        rescuedFingerprints: [],
        dismissedMemories: [],
        dismissedLivePromptIds: [],
        idleBudget: { dateKey: '2026-01-01', usedToday: 0 },
        semanticVerdictCache: {},
      }),
      'utf8',
    );

    const migratedStore = new DistillPolicyStore({ filePath: policyFile, homeDir: root });
    expect(migratedStore.getPolicy().autoL2ScriptsEnabled).toBe(false);
    expect(migratedStore.getPolicy().enabledDetectors.workflow_skill).toBe(false);
    expect(migratedStore.getState().workflowSkillDefaultDisabledMigrated).toBe(true);

    // Persisted on disk right away
    const persistedJson = JSON.parse(readFileSync(policyFile, 'utf8')) as {
      workflowSkillDefaultDisabledMigrated?: boolean;
    };
    expect(persistedJson.workflowSkillDefaultDisabledMigrated).toBe(true);

    // User turns on via enabledDetectors.workflow_skill -> syncs autoL2ScriptsEnabled to true
    migratedStore.updatePolicy({
      enabledDetectors: {
        ...migratedStore.getPolicy().enabledDetectors,
        workflow_skill: true,
      },
    });
    expect(migratedStore.getPolicy().enabledDetectors.workflow_skill).toBe(true);
    expect(migratedStore.getPolicy().autoL2ScriptsEnabled).toBe(true);

    // Reloading respects user's opt-in choice permanently
    const reloaded = new DistillPolicyStore({ filePath: policyFile, homeDir: root });
    expect(reloaded.getPolicy().enabledDetectors.workflow_skill).toBe(true);
    expect(reloaded.getPolicy().autoL2ScriptsEnabled).toBe(true);

    // User turns back off via autoL2ScriptsEnabled -> syncs workflow_skill to false
    reloaded.updatePolicy({ autoL2ScriptsEnabled: false });
    expect(reloaded.getPolicy().autoL2ScriptsEnabled).toBe(false);
    expect(reloaded.getPolicy().enabledDetectors.workflow_skill).toBe(false);
  });
});
