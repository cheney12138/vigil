import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { mergePolicies, parsePolicyJson } from '@agentpulse/policy';
import { afterEach, describe, expect, it } from 'vitest';

import {
  isProjectExcludedSync,
  normalizeProjectExcludePathSync,
  resolveProjectMatchPathsSync,
} from '../src/adapters/managed-artifacts/paths.js';
import { FsPolicyEvaluator, loadMergedPolicySync } from '../src/adapters/policy/fs-policy-loader.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import {
  loadRepoCodeRulesSync,
  loadRepoCommandGuardsSync,
} from '../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-exclude-projects-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createGitRepoFixture(repoDir: string): Promise<string> {
  await mkdir(path.join(repoDir, '.git'), { recursive: true });
  return realpath(repoDir);
}

async function createGitWorktreeFixture(
  mainRepoDir: string,
  worktreeDir: string,
  options?: { readonly relativeGitDir?: boolean },
): Promise<string> {
  const wtName = path.basename(worktreeDir);
  const wtAdminDir = path.join(mainRepoDir, '.git', 'worktrees', wtName);
  await mkdir(wtAdminDir, { recursive: true });
  await writeFile(path.join(wtAdminDir, 'commondir'), '../..\n', 'utf8');

  await mkdir(worktreeDir, { recursive: true });
  const canonicalWtDir = await realpath(worktreeDir);
  const gitDirTarget = options?.relativeGitDir
    ? path.relative(canonicalWtDir, wtAdminDir)
    : wtAdminDir;
  await writeFile(path.join(canonicalWtDir, '.git'), `gitdir: ${gitDirTarget}\n`, 'utf8');
  return canonicalWtDir;
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('policy excludeProjects schema & parser', () => {
  it('解析、归一化并去重三类规则的 excludeProjects，空值时省略字段', () => {
    const policy = parsePolicyJson(
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'cmd-with-exclude',
            pattern: 'git push',
            action: 'confirm',
            reason: '需确认推送',
            excludeProjects: ['  /tmp/repo-a/  ', '/tmp/repo-a', '///', '', '   ', 42, '~/work/demo/'],
          },
          {
            id: 'cmd-empty-exclude',
            pattern: 'rm -rf',
            action: 'deny',
            reason: '禁止强制删除',
            excludeProjects: ['   ', ''],
          },
        ],
        codeRules: [
          {
            id: 'code-with-exclude',
            files: ['src/**/*.ts'],
            forbidPattern: 'console\\.log',
            severity: 'amber',
            reason: '禁止 console.log',
            excludeProjects: ['/tmp/repo-a///', '/tmp/repo-a', '~/apps/web/'],
          },
        ],
        deliveryContracts: [
          {
            id: 'contract-with-exclude',
            whenModified: ['src/**/*.ts'],
            requireVerify: ['vitest'],
            label: '运行测试',
            verifyHint: 'npx vitest run',
            excludeProjects: ['/tmp/repo-a/', '/tmp/repo-a'],
          },
        ],
      }),
    );

    expect(policy.commandGuards[0]?.excludeProjects).toEqual(['/tmp/repo-a', '/', '~/work/demo']);
    expect('excludeProjects' in (policy.commandGuards[1] ?? {})).toBe(false);
    expect(policy.codeRules[0]?.excludeProjects).toEqual(['/tmp/repo-a', '~/apps/web']);
    expect(policy.deliveryContracts[0]?.excludeProjects).toEqual(['/tmp/repo-a']);
  });

  it('mergePolicies 保留未被覆盖的全局规则 excludeProjects，覆盖时以新层为准', () => {
    const globalPolicy = parsePolicyJson(
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'g-keep',
            pattern: 'git push',
            action: 'confirm',
            reason: 'confirm push',
            excludeProjects: ['/tmp/repo-a'],
          },
          {
            id: 'g-override',
            pattern: 'npm publish',
            action: 'confirm',
            reason: 'confirm publish',
            excludeProjects: ['/tmp/repo-a'],
          },
        ],
      }),
    );
    const projectPolicy = parsePolicyJson(
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'g-override',
            pattern: 'npm publish',
            action: 'deny',
            reason: 'deny publish',
          },
        ],
      }),
    );

    const merged = mergePolicies(globalPolicy, projectPolicy, { allowDowngrade: true });
    expect(merged.commandGuards.find((r) => r.id === 'g-keep')?.excludeProjects).toEqual([
      '/tmp/repo-a',
    ]);
    expect(
      merged.commandGuards.find((r) => r.id === 'g-override')?.excludeProjects,
    ).toBeUndefined();
    expect(merged.commandGuards.find((r) => r.id === 'g-override')?.action).toBe('deny');
  });
});

describe('worktree-aware project path helpers', () => {
  it('normalizeProjectExcludePathSync 处理 ~、~/、realpath 与尾部斜杠', async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, 'home');
    const realRepo = path.join(fakeHome, 'work', 'repo-real');
    const linkRepo = path.join(fakeHome, 'work', 'repo-link');
    await mkdir(realRepo, { recursive: true });
    await symlink(realRepo, linkRepo);

    const canonicalRepo = await realpath(realRepo);
    const canonicalHome = await realpath(fakeHome);

    expect(normalizeProjectExcludePathSync('~/work/repo-real/', fakeHome)).toBe(canonicalRepo);
    expect(normalizeProjectExcludePathSync('~/work/repo-link/', fakeHome)).toBe(canonicalRepo);
    expect(normalizeProjectExcludePathSync('  ~  ', fakeHome)).toBe(canonicalHome);
    expect(normalizeProjectExcludePathSync('/', fakeHome)).toBe('/');
    expect(
      normalizeProjectExcludePathSync(path.join(fakeHome, 'not-created-yet') + '/', fakeHome),
    ).toBe(path.join(path.resolve(fakeHome), 'not-created-yet'));
  });

  it('resolveProjectMatchPathsSync 自动穿透 git worktree 的相对与绝对 gitdir', async () => {
    const root = await makeTempDir();
    const repoA = await createGitRepoFixture(path.join(root, 'repo-a'));
    const wtAbs = await createGitWorktreeFixture(repoA, path.join(root, 'wt-abs'));
    const wtRel = await createGitWorktreeFixture(repoA, path.join(root, 'wt-rel'), {
      relativeGitDir: true,
    });
    const wtSub = path.join(wtRel, 'packages', 'core');
    await mkdir(wtSub, { recursive: true });

    expect(resolveProjectMatchPathsSync(repoA)).toEqual([repoA]);

    expect(resolveProjectMatchPathsSync(wtAbs)).toEqual([wtAbs, repoA]);
    expect(resolveProjectMatchPathsSync(wtSub)).toEqual([
      wtRel,
      repoA,
      await realpath(wtSub),
    ]);
  });

  it('isProjectExcludedSync 支持精确匹配、父目录匹配且不误伤同前缀兄弟目录', async () => {
    const root = await makeTempDir();
    const repoA = await createGitRepoFixture(path.join(root, 'repo'));
    const repoSibling = await createGitRepoFixture(path.join(root, 'repo-sibling'));
    const subDir = path.join(repoA, 'src', 'domain');
    await mkdir(subDir, { recursive: true });

    expect(isProjectExcludedSync([repoA], resolveProjectMatchPathsSync(repoA))).toBe(true);
    expect(isProjectExcludedSync([repoA], resolveProjectMatchPathsSync(subDir))).toBe(true);
    expect(isProjectExcludedSync([repoA], resolveProjectMatchPathsSync(repoSibling))).toBe(false);
    expect(isProjectExcludedSync([root], resolveProjectMatchPathsSync(repoSibling))).toBe(true);
  });
});

describe('loadMergedPolicySync & FsPolicyEvaluator 全局排除与缓存隔离', () => {
  it('按项目排除全局三类规则，自动覆盖子目录与 git worktree，不污染缓存，且保留仓库同名规则', async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, 'home');
    const vigilRoot = path.join(fakeHome, '.vigil');
    const globalPath = path.join(fakeHome, '.agentpulse', 'rules.json');

    const repoA = await createGitRepoFixture(path.join(fakeHome, 'work', 'repo-a'));
    const repoASub = path.join(repoA, 'apps', 'desktop');
    await mkdir(repoASub, { recursive: true });
    const repoAWorktree = await createGitWorktreeFixture(
      repoA,
      path.join(fakeHome, 'work', 'repo-a-wt'),
      { relativeGitDir: true },
    );
    const repoB = await createGitRepoFixture(path.join(fakeHome, 'work', 'repo-b'));
    const repoASibling = await createGitRepoFixture(path.join(fakeHome, 'work', 'repo-a-2'));

    await writeJson(globalPath, {
      version: 1,
      commandGuards: [
        {
          id: 'g-push',
          pattern: 'git push',
          action: 'deny',
          reason: '全局禁止 push',
          excludeProjects: ['~/work/repo-a/'],
        },
        {
          id: 'g-always',
          pattern: 'rm -rf /',
          action: 'deny',
          reason: '全局一直生效',
        },
      ],
      codeRules: [
        {
          id: 'c-no-console',
          files: ['**/*.ts'],
          forbidPattern: 'console\\.log',
          severity: 'red',
          reason: '禁止 console.log',
          excludeProjects: [repoA],
        },
      ],
      deliveryContracts: [
        {
          id: 'd-vitest',
          whenModified: ['src/**/*.ts'],
          requireVerify: ['vitest'],
          label: '必须跑 vitest',
          verifyHint: 'npx vitest run',
          excludeProjects: [repoA],
        },
      ],
    });

    // repoA 仓库层定义同名规则 g-push（即使 action 更低也能生效，因为全局层已被排除）
    await writeJson(path.join(repoA, '.agentpulse', 'rules.json'), {
      version: 1,
      commandGuards: [
        {
          id: 'g-push',
          pattern: 'git push',
          action: 'confirm',
          reason: 'repoA 自身仅需确认 push',
        },
      ],
    });

    const loadOpts = { homeDir: fakeHome, vigilRoot };

    // 1. sync loader
    const policyA = loadMergedPolicySync(repoA, globalPath, loadOpts);
    expect(policyA.commandGuards.map((r) => [r.id, r.action, r.originScope])).toEqual([
      ['g-always', 'deny', 'global'],
      ['g-push', 'confirm', 'repo'],
    ]);
    expect(policyA.codeRules).toHaveLength(0);
    expect(policyA.deliveryContracts).toHaveLength(0);

    const policyASub = loadMergedPolicySync(repoASub, globalPath, loadOpts);
    expect(policyASub.codeRules).toHaveLength(0);
    expect(policyASub.deliveryContracts).toHaveLength(0);

    const policyWt = loadMergedPolicySync(repoAWorktree, globalPath, loadOpts);
    expect(policyWt.commandGuards.map((r) => r.id)).toEqual(['g-always']);
    expect(policyWt.codeRules).toHaveLength(0);
    expect(policyWt.deliveryContracts).toHaveLength(0);

    const policyB = loadMergedPolicySync(repoB, globalPath, loadOpts);
    expect(policyB.commandGuards.map((r) => [r.id, r.action])).toEqual([
      ['g-push', 'deny'],
      ['g-always', 'deny'],
    ]);
    expect(policyB.codeRules.map((r) => r.id)).toEqual(['c-no-console']);
    expect(policyB.deliveryContracts.map((r) => r.id)).toEqual(['d-vitest']);

    const policySibling = loadMergedPolicySync(repoASibling, globalPath, loadOpts);
    expect(policySibling.commandGuards.map((r) => r.id)).toEqual(['g-push', 'g-always']);

    // 2. async FsPolicyEvaluator mtime cache isolation: repoA -> repoB -> repoA -> worktree -> repoB
    const evaluator = new FsPolicyEvaluator({
      globalPolicyPath: globalPath,
      homeDir: fakeHome,
      vigilRoot,
    });

    const evalA1 = await evaluator.loadMergedPolicy(repoA);
    expect(evalA1.codeRules).toHaveLength(0);
    expect(evalA1.deliveryContracts).toHaveLength(0);
    expect(evalA1.commandGuards.find((r) => r.id === 'g-push')?.action).toBe('confirm');

    const evalB1 = await evaluator.loadMergedPolicy(repoB);
    expect(evalB1.codeRules.map((r) => r.id)).toEqual(['c-no-console']);
    expect(evalB1.deliveryContracts.map((r) => r.id)).toEqual(['d-vitest']);
    expect(evalB1.commandGuards.find((r) => r.id === 'g-push')?.action).toBe('deny');

    const evalA2 = await evaluator.loadMergedPolicy(repoA);
    expect(evalA2.codeRules).toHaveLength(0);
    expect(evalA2.deliveryContracts).toHaveLength(0);

    const evalWt = await evaluator.loadMergedPolicy(repoAWorktree);
    expect(evalWt.codeRules).toHaveLength(0);
    expect(evalWt.commandGuards.map((r) => r.id)).toEqual(['g-always']);

    const evalB2 = await evaluator.loadMergedPolicy(repoB);
    expect(evalB2.codeRules.map((r) => r.id)).toEqual(['c-no-console']);
    expect(evalB2.commandGuards.find((r) => r.id === 'g-push')?.action).toBe('deny');
  });
});

describe('Pi beacon excludeProjects 镜像行为', () => {
  it('loadRepoCommandGuardsSync 与 loadRepoCodeRulesSync 按项目排除全局规则并穿透 worktree', async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, 'home');
    const vigilRoot = path.join(fakeHome, '.vigil');
    const globalPath = path.join(fakeHome, '.agentpulse', 'rules.json');

    const repoA = await createGitRepoFixture(path.join(fakeHome, 'projects', 'repo-a'));
    const repoASub = path.join(repoA, 'src');
    await mkdir(repoASub, { recursive: true });
    const repoAWorktree = await createGitWorktreeFixture(
      repoA,
      path.join(fakeHome, 'projects', 'repo-a-wt'),
      { relativeGitDir: true },
    );
    const repoB = await createGitRepoFixture(path.join(fakeHome, 'projects', 'repo-b'));

    await writeJson(globalPath, {
      version: 1,
      commandGuards: [
        {
          id: 'pi-g-push',
          pattern: 'git push',
          action: 'deny',
          reason: '全局禁止推送',
          excludeProjects: ['~/projects/repo-a/'],
        },
        {
          id: 'pi-g-always',
          pattern: 'git clean -fdx',
          action: 'confirm',
          reason: '全局确认 clean',
        },
      ],
      codeRules: [
        {
          id: 'pi-c-console',
          files: ['**/*.ts'],
          forbidPattern: 'console\\.log',
          severity: 'red',
          reason: '全局禁止 console.log',
          excludeProjects: [repoA],
        },
      ],
    });

    await writeJson(path.join(repoA, '.agentpulse', 'rules.json'), {
      version: 1,
      commandGuards: [
        {
          id: 'pi-g-push',
          pattern: 'git push',
          action: 'confirm',
          reason: 'repoA 改为确认',
        },
      ],
      codeRules: [
        {
          id: 'pi-c-console',
          files: ['**/*.ts'],
          forbidPattern: 'console\\.log',
          severity: 'amber',
          reason: 'repoA 降级为提醒',
        },
      ],
    });

    const opts = { homeDir: fakeHome, vigilRoot, globalPolicyPath: globalPath };

    const cmdsA = loadRepoCommandGuardsSync(repoA, opts) as Array<{ id: string; action: string; originScope: string }>;
    expect(cmdsA.map((r) => [r.id, r.action, r.originScope])).toEqual([
      ['pi-g-always', 'confirm', 'global'],
      ['pi-g-push', 'confirm', 'repo'],
    ]);

    const cmdsASub = loadRepoCommandGuardsSync(repoASub, opts) as Array<{ id: string; action: string }>;
    expect(cmdsASub.find((r) => r.id === 'pi-g-push')?.action).toBe('confirm');

    const cmdsWt = loadRepoCommandGuardsSync(repoAWorktree, opts) as Array<{ id: string }>;
    expect(cmdsWt.map((r) => r.id)).toEqual(['pi-g-always']);

    const cmdsB = loadRepoCommandGuardsSync(repoB, opts) as Array<{ id: string; action: string }>;
    expect(cmdsB.map((r) => [r.id, r.action])).toEqual([
      ['pi-g-push', 'deny'],
      ['pi-g-always', 'confirm'],
    ]);

    const codeA = loadRepoCodeRulesSync(repoA, opts) as Array<{ id: string; severity: string }>;
    expect(codeA.map((r) => [r.id, r.severity])).toEqual([['pi-c-console', 'amber']]);

    const codeWt = loadRepoCodeRulesSync(repoAWorktree, opts) as Array<{ id: string }>;
    expect(codeWt).toEqual([]);

    const codeB = loadRepoCodeRulesSync(repoB, opts) as Array<{ id: string; severity: string }>;
    expect(codeB.map((r) => [r.id, r.severity])).toEqual([['pi-c-console', 'red']]);
  });
});
