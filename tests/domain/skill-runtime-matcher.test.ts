import { describe, expect, it } from 'vitest';

import {
  buildSkillDeliveryContractData,
  findBypassedSkillForCommand,
  findViolatedDeliveryGateSkills,
  isCommitOrReleaseCommand,
  isSkillScriptInvocation,
  isVerificationSkillSteps,
  matchesFileScopes,
  normalizeStepCommandForMatch,
  type ActiveProjectSkillMeta,
} from '../../src/domain/distillation/index.js';

describe('skill-runtime-matcher (pure L2 JIT Nudge & L3 Commit Gate)', () => {
  const tsSkill: ActiveProjectSkillMeta = {
    slug: 'ts-verify',
    assetId: 'asset-ts-1',
    title: 'TS 纯净度与单测回归',
    projectName: 'vigil',
    projectCwd: '/Users/dev/work/vigil',
    fileScopes: ['src/**', 'tests/*.test.ts'],
    deliveryGateEnabled: true,
    steps: ['npm run check:purity', 'npm run typecheck', 'npx vitest run'],
    scriptPath: '/Users/dev/.agents/skills/vigil-ts-verify/scripts/run.sh',
  };

  const swiftSkill: ActiveProjectSkillMeta = {
    slug: 'vigil-swift-verify',
    assetId: 'asset-swift-1',
    title: 'Swift 构建与测试',
    projectName: 'vigil',
    projectCwd: '/Users/dev/work/vigil',
    fileScopes: ['macos/**', '*.swift'],
    deliveryGateEnabled: false,
    steps: ['cd macos && swift build', 'cd macos && swift test'],
    scriptPath: '/Users/dev/.agents/skills/vigil-swift-verify/scripts/run.sh',
  };

  it('matchesFileScopes handles dir/**, *.ext, single-level *, exact paths, and empty scopes', () => {
    expect(
      matchesFileScopes(
        ['./src/domain/a.ts', 'tests/foo.test.ts', 'tests/nested/bar.test.ts', 'README.md'],
        ['src/**', 'tests/*.test.ts'],
      ),
    ).toEqual(['src/domain/a.ts', 'tests/foo.test.ts']);

    expect(
      matchesFileScopes(
        ['Package.swift', 'macos/Sources/App.swift', 'src/index.ts'],
        ['*.swift'],
      ),
    ).toEqual(['Package.swift', 'macos/Sources/App.swift']);

    expect(
      matchesFileScopes(['package.json', 'src/package.json'], ['package.json']),
    ).toEqual(['package.json']);

    // Empty fileScopes matches source changes while excluding doc/lock/OS noise
    expect(
      matchesFileScopes(
        [
          'README.md',
          'docs/notes.txt',
          '.DS_Store',
          'package-lock.json',
          'yarn.lock',
          'pnpm-lock.yaml',
          'src/app.ts',
        ],
        [],
      ),
    ).toEqual(['src/app.ts']);
  });

  it('isCommitOrReleaseCommand detects commit/release commands and ignores read-only git', () => {
    expect(isCommitOrReleaseCommand('git commit -m "feat: add matcher"')).toBe(true);
    expect(isCommitOrReleaseCommand('git add . && git commit -m "save"')).toBe(true);
    expect(isCommitOrReleaseCommand('git -C /Users/dev/work/vigil push origin main')).toBe(true);
    expect(isCommitOrReleaseCommand('MCAK_PROXY=http://127.0.0.1:7890 mcak release 0.2.0')).toBe(
      true,
    );
    expect(isCommitOrReleaseCommand('npm publish --access public')).toBe(true);
    expect(isCommitOrReleaseCommand('pnpm publish')).toBe(true);
    expect(isCommitOrReleaseCommand('yarn publish')).toBe(true);
    expect(isCommitOrReleaseCommand('gh release create v0.2.0')).toBe(true);

    expect(isCommitOrReleaseCommand('git status')).toBe(false);
    expect(isCommitOrReleaseCommand('git diff --stat')).toBe(false);
    expect(isCommitOrReleaseCommand('git log -n 5')).toBe(false);
    expect(isCommitOrReleaseCommand('git log --grep="git commit"')).toBe(false);
    expect(isCommitOrReleaseCommand('echo "git commit"')).toBe(false);
  });

  it('isSkillScriptInvocation matches full scriptPath, skills/<slug>, and vigil-<slug>', () => {
    expect(
      isSkillScriptInvocation(
        'bash /Users/dev/.agents/skills/vigil-ts-verify/scripts/run.sh',
        tsSkill,
      ),
    ).toBe(true);
    expect(
      isSkillScriptInvocation('bash skills/ts-verify/scripts/run.sh --dry-run', tsSkill),
    ).toBe(true);
    expect(
      isSkillScriptInvocation('bash ~/.agents/skills/vigil-ts-verify/scripts/run.sh', tsSkill),
    ).toBe(true);
    expect(
      isSkillScriptInvocation('bash ~/.agents/skills/vigil-swift-verify/scripts/run.sh', swiftSkill),
    ).toBe(true);
    expect(
      isSkillScriptInvocation('echo "vigil-ts-verify/scripts/run.sh"', tsSkill),
    ).toBe(false);
    expect(isSkillScriptInvocation('npm run check:purity', tsSkill)).toBe(false);
  });

  it('normalizeStepCommandForMatch collapses spaces and strips leading cd && and trailing tail/head', () => {
    expect(
      normalizeStepCommandForMatch(
        'cd "/Users/dev/work/vigil" &&  npm   run   check:purity  2>&1 | tail -6 ',
      ),
    ).toBe('npm run check:purity');
    expect(
      normalizeStepCommandForMatch('cd macos && swift test | head -n 30'),
    ).toBe('swift test');
  });

  it('findBypassedSkillForCommand nudges manual step execution once and skips run.sh or commits', () => {
    const skills = [tsSkill, swiftSkill];
    const emptyNudged = new Set<string>();

    const hit = findBypassedSkillForCommand(
      'cd /Users/dev/work/vigil && npm run check:purity 2>&1 | tail -6',
      skills,
      emptyNudged,
    );
    expect(hit).toBeDefined();
    expect(hit?.skill.slug).toBe('ts-verify');
    expect(hit?.matchedStep).toBe('npm run check:purity');
    expect(hit?.nudgeMessage).toBe(
      '[Vigil] 本仓已启用完整技能 vigil-ts-verify（共 3 步），建议直接执行 bash /Users/dev/.agents/skills/vigil-ts-verify/scripts/run.sh 避免漏跑步骤。',
    );

    // Chained && command also matches
    const chainedHit = findBypassedSkillForCommand(
      'cd /Users/dev/work/vigil/macos && swift build && swift test',
      skills,
      emptyNudged,
    );
    expect(chainedHit?.skill.slug).toBe('vigil-swift-verify');
    expect(chainedHit?.nudgeMessage).toContain('vigil-swift-verify（共 2 步）');

    // Already nudged skill is skipped
    expect(
      findBypassedSkillForCommand('npm run check:purity', skills, new Set(['ts-verify'])),
    ).toBeUndefined();

    // Direct run.sh invocation or commit command never triggers JIT nudge
    expect(
      findBypassedSkillForCommand(
        `bash ${tsSkill.scriptPath}`,
        skills,
        emptyNudged,
      ),
    ).toBeUndefined();
    expect(
      findBypassedSkillForCommand('git commit -m "done"', skills, emptyNudged),
    ).toBeUndefined();

    // Single-step skills (< 2 steps) never trigger JIT nudge
    const singleStepSkill: ActiveProjectSkillMeta = {
      ...tsSkill,
      slug: 'one-step',
      steps: ['npm run check:purity'],
    };
    expect(
      findBypassedSkillForCommand('npm run check:purity', [singleStepSkill], emptyNudged),
    ).toBeUndefined();
  });

  it('isVerificationSkillSteps accepts test/check/lint/build commands and rejects pure probe/deploy/restart scripts', () => {
    expect(isVerificationSkillSteps(['npx vitest run'])).toBe(true);
    expect(isVerificationSkillSteps(['npm run check:purity', 'npm run typecheck'])).toBe(true);
    expect(isVerificationSkillSteps(['cd macos && swift build && swift test'])).toBe(true);
    expect(isVerificationSkillSteps(['xcodebuild -scheme Vigil build'])).toBe(true);
    expect(isVerificationSkillSteps(['./scripts/check_architecture.sh'])).toBe(true);
    expect(isVerificationSkillSteps(['pytest -q', 'mypy src'])).toBe(true);
    expect(isVerificationSkillSteps(['pnpm run build:workspaces'])).toBe(true);

    expect(isVerificationSkillSteps([])).toBe(false);
    expect(
      isVerificationSkillSteps([
        'node scripts/probe.mjs',
        'curl -s http://127.0.0.1:8080/health',
        'launchctl kickstart -k gui/501/com.vigil.daemon',
        'mcak dev --no-restart',
        'rsync -av dist/ /tmp/out',
      ]),
    ).toBe(false);
    expect(
      isVerificationSkillSteps(['cd macos && mcak dev --no-restart', 'tail -n 20 app.log']),
    ).toBe(false);
  });

  it('findViolatedDeliveryGateSkills enforces L3 commit gate only when gated scope mutated without full verification', () => {
    const skills = [tsSkill, swiftSkill];

    // Non-commit command never violates gate
    expect(
      findViolatedDeliveryGateSkills({
        rawCommand: 'git status',
        skills,
        mutatedRelativePaths: ['src/domain/a.ts'],
        passedSkillSlugs: new Set(),
        passedCommands: [],
      }),
    ).toEqual([]);

    // Unrelated file mutation does not trigger tsSkill gate; swiftSkill has deliveryGateEnabled: false
    expect(
      findViolatedDeliveryGateSkills({
        rawCommand: 'git commit -m "docs"',
        skills,
        mutatedRelativePaths: ['macos/Sources/App.swift'],
        passedSkillSlugs: new Set(),
        passedCommands: [],
      }),
    ).toEqual([]);

    // Missing all steps reports all steps in missingSteps
    const allMissing = findViolatedDeliveryGateSkills({
      rawCommand: 'git commit -m "feat: initial"',
      skills,
      mutatedRelativePaths: ['src/domain/a.ts'],
      passedSkillSlugs: new Set(),
      passedCommands: [],
    });
    expect(allMissing).toHaveLength(1);
    expect(allMissing[0]?.missingSteps).toEqual([
      'npm run check:purity',
      'npm run typecheck',
      'npx vitest run',
    ]);

    // Missing one of the required steps triggers violation with exact missingSteps
    const violated = findViolatedDeliveryGateSkills({
      rawCommand: 'git commit -m "feat: domain change"',
      skills,
      mutatedRelativePaths: ['src/domain/a.ts', 'README.md'],
      passedSkillSlugs: new Set(),
      passedCommands: ['npm run check:purity', 'npm run typecheck'],
    });
    expect(violated).toHaveLength(1);
    expect(violated[0]?.skill.slug).toBe('ts-verify');
    expect(violated[0]?.matchedFiles).toEqual(['src/domain/a.ts']);
    expect(violated[0]?.missingSteps).toEqual(['npx vitest run']);

    // Satisfied when passedSkillSlugs includes skill slug
    expect(
      findViolatedDeliveryGateSkills({
        rawCommand: 'git commit -m "feat: ok"',
        skills,
        mutatedRelativePaths: ['src/domain/a.ts'],
        passedSkillSlugs: new Set(['ts-verify']),
        passedCommands: [],
      }),
    ).toEqual([]);

    // Satisfied when all steps appeared in passedCommands (even with cd/tail noise or && chaining)
    expect(
      findViolatedDeliveryGateSkills({
        rawCommand: 'git push origin main',
        skills,
        mutatedRelativePaths: ['src/domain/a.ts'],
        passedSkillSlugs: new Set(),
        passedCommands: [
          'cd /Users/dev/work/vigil && npm run check:purity 2>&1 | tail -6 && npm run typecheck',
          'npx vitest run tests/domain/skill-runtime-matcher.test.ts',
        ],
      }),
    ).toEqual([]);
  });

  it('buildSkillDeliveryContractData builds DeliveryContractRule-compatible structure accepting run.sh or all steps', () => {
    const contract = buildSkillDeliveryContractData(tsSkill);
    expect(contract).toEqual({
      id: 'skill-gate:ts-verify',
      whenModified: ['src/**', 'tests/*.test.ts'],
      requireVerify: contract.requireVerify,
      label: 'TS 纯净度与单测回归',
      verifyHint: `bash ${tsSkill.scriptPath}`,
      enabled: true,
      assetId: 'asset-ts-1',
      source: 'distill',
    });
    expect(contract.requireVerify).toHaveLength(3);

    // Every requireVerify regex matches direct run.sh execution
    const runShCmd = `bash ${tsSkill.scriptPath}`;
    for (const pattern of contract.requireVerify) {
      expect(new RegExp(pattern, 'iu').test(runShCmd)).toBe(true);
    }

    // Equivalent step commands satisfy their corresponding requireVerify entry, while partial steps leave gaps
    expect(new RegExp(contract.requireVerify[0]!, 'iu').test('npm run check:purity')).toBe(true);
    expect(new RegExp(contract.requireVerify[1]!, 'iu').test('npm run typecheck')).toBe(true);
    expect(new RegExp(contract.requireVerify[2]!, 'iu').test('npx vitest run')).toBe(true);
    expect(new RegExp(contract.requireVerify[2]!, 'iu').test('npm run check:purity')).toBe(false);

    // Empty fileScopes falls back to ['**']
    const globalScopeContract = buildSkillDeliveryContractData({
      ...swiftSkill,
      fileScopes: [],
    });
    expect(globalScopeContract.whenModified).toEqual(['**']);
  });
});
