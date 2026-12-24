import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { evaluateCommandGuards, type AgentPulsePolicy } from '@agentpulse/policy';

// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  buildPrivateProjectHandbookHintSync,
  computeVigilProjectSlug as beaconComputeSlug,
  loadRepoCommandGuardsSync,
} from '../extensions/pi/agent-pulse-beacon.ts';
import {
  computeVigilProjectSlug,
  formatDisplayPath,
  resolveVigilRoot,
  vigilAgentsDir,
  vigilBackupsDir,
  vigilHandbookDir,
  vigilHandbookProjectsDir,
  vigilHandbookRulesDir,
  vigilHandbookSkillPath,
  vigilManifestPath,
  vigilProjectDir,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
  vigilProjectPolicyPath,
  vigilProjectsDir,
} from '../src/adapters/managed-artifacts/paths.js';
import {
  FsPolicyEvaluator,
  loadMergedPolicySync,
  privateProjectPolicyPath,
} from '../src/adapters/policy/fs-policy-loader.js';
import type { WorkWave } from '../src/domain/types.js';

const tempDirs: string[] = [];
const originalVigilHome = process.env.VIGIL_HOME;

async function makeTempDir(prefix = 'vigil-three-layer-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (originalVigilHome === undefined) {
    delete process.env.VIGIL_HOME;
  } else {
    process.env.VIGIL_HOME = originalVigilHome;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('~/.vigil/ paths & project slug', () => {
  it('resolveVigilRoot 严格遵循 vigilRoot > env.VIGIL_HOME（homeDir 未传时读 process.env）> homeDir/.vigil', () => {
    process.env.VIGIL_HOME = '/tmp/env-vigil-root';

    expect(resolveVigilRoot({ vigilRoot: '/tmp/explicit-root', homeDir: '/tmp/h' })).toBe(
      '/tmp/explicit-root',
    );
    expect(resolveVigilRoot()).toBe('/tmp/env-vigil-root');
    // 传入 homeDir 时隔离 process.env.VIGIL_HOME，便于沙盒测试
    expect(resolveVigilRoot({ homeDir: '/tmp/sandbox-home' })).toBe(
      path.join('/tmp/sandbox-home', '.vigil'),
    );
    // 显式注入 env 时优先使用注入的 env.VIGIL_HOME
    expect(
      resolveVigilRoot({
        homeDir: '/tmp/sandbox-home',
        env: { VIGIL_HOME: '/tmp/injected-env-root' },
      }),
    ).toBe('/tmp/injected-env-root');
  });

  it('派生所有 ~/.vigil 子路径并正确格式化 ~ 显示路径', () => {
    const homeDir = '/Users/alice';
    const opts = { homeDir };
    expect(vigilManifestPath(opts)).toBe('/Users/alice/.vigil/manifest.json');
    expect(vigilHandbookDir(opts)).toBe('/Users/alice/.vigil/handbook');
    expect(vigilHandbookSkillPath(opts)).toBe('/Users/alice/.vigil/handbook/SKILL.md');
    expect(vigilHandbookRulesDir(opts)).toBe('/Users/alice/.vigil/handbook/rules');
    expect(vigilHandbookProjectsDir(opts)).toBe('/Users/alice/.vigil/handbook/projects');
    expect(vigilAgentsDir(opts)).toBe('/Users/alice/.vigil/agents');
    expect(vigilProjectsDir(opts)).toBe('/Users/alice/.vigil/projects');
    expect(vigilBackupsDir(opts)).toBe('/Users/alice/.vigil/backups');

    expect(formatDisplayPath('/Users/alice/.vigil/manifest.json', homeDir)).toBe(
      '~/.vigil/manifest.json',
    );
    expect(formatDisplayPath('/Users/alice', homeDir)).toBe('~');
    expect(formatDisplayPath('/Users/alice2/other', homeDir)).toBe('/Users/alice2/other');
  });

  it('computeVigilProjectSlug 规整软链接、截断超长名、回退中文名，并与 Pi Beacon 算法完全一致', async () => {
    const dir = await makeTempDir();
    const realRepo = path.join(dir, 'My__Awesome.Repo--With-Very-Long-Name-Exceeding-32');
    const linkRepo = path.join(dir, 'repo-symlink');
    const unicodeRepo = path.join(dir, '中文项目');
    await mkdir(realRepo, { recursive: true });
    await mkdir(unicodeRepo, { recursive: true });
    await symlink(realRepo, linkRepo);

    const slugFromReal = computeVigilProjectSlug(realRepo);
    const slugFromLink = computeVigilProjectSlug(linkRepo);
    const slugFromTrailingSep = computeVigilProjectSlug(`${realRepo}${path.sep}`);
    expect(slugFromReal).toBe(slugFromLink);
    expect(slugFromReal).toBe(slugFromTrailingSep);
    expect(slugFromReal).toMatch(/^[a-z0-9-]{1,32}-[0-9a-f]{8}$/u);
    expect(beaconComputeSlug(realRepo)).toBe(slugFromReal);
    expect(beaconComputeSlug(linkRepo)).toBe(slugFromReal);

    const unicodeSlug = computeVigilProjectSlug(unicodeRepo);
    expect(unicodeSlug).toMatch(/^project-[0-9a-f]{8}$/u);
    expect(beaconComputeSlug(unicodeRepo)).toBe(unicodeSlug);

    const opts = { homeDir: path.join(dir, 'home') };
    expect(vigilProjectDir(realRepo, opts)).toBe(
      path.join(dir, 'home', '.vigil', 'projects', slugFromReal),
    );
    expect(vigilProjectMetaPath(realRepo, opts)).toBe(
      path.join(dir, 'home', '.vigil', 'projects', slugFromReal, 'meta.json'),
    );
    expect(vigilProjectPolicyPath(realRepo, opts)).toBe(
      path.join(dir, 'home', '.vigil', 'projects', slugFromReal, 'rules.json'),
    );
    expect(vigilProjectHandbookPath(realRepo, opts)).toBe(
      path.join(dir, 'home', '.vigil', 'handbook', 'projects', `${slugFromReal}.md`),
    );
  });
});

describe('3 层策略合并（Global → Private Project → Repo）', () => {
  it('loadMergedPolicySync 按 Global < Private Project < Repo 优先级合并并支持禁用/容错', async () => {
    const dir = await makeTempDir();
    const fakeHome = path.join(dir, 'home');
    const repoDir = path.join(dir, 'workspace');
    await mkdir(path.join(fakeHome, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });

    const globalPath = path.join(fakeHome, '.agentpulse', 'rules.json');
    const privatePath = privateProjectPolicyPath(repoDir, { homeDir: fakeHome });
    await mkdir(path.dirname(privatePath), { recursive: true });
    const repoPath = path.join(repoDir, '.agentpulse', 'rules.json');

    // 全缺失时快速返回 EMPTY_POLICY
    const empty = loadMergedPolicySync(repoDir, undefined, { homeDir: fakeHome });
    expect(empty.commandGuards).toEqual([]);
    expect(empty.codeRules).toEqual([]);
    expect(empty.deliveryContracts).toEqual([]);

    // 1. Global
    await writeFile(
      globalPath,
      JSON.stringify({
        commandGuards: [
          { id: 'r-global', pattern: 'rm -rf', action: 'deny', reason: 'global deny' },
          { id: 'r-override-priv', pattern: 'deploy', action: 'deny', reason: 'from global' },
          { id: 'r-override-repo', pattern: 'push', action: 'deny', reason: 'from global' },
          { id: 'r-disable-priv', pattern: 'chmod', action: 'confirm', reason: 'from global' },
        ],
      }),
      'utf8',
    );

    // 2. Private Project（覆盖 r-override-priv / r-override-repo，禁用 r-disable-priv，新增 r-priv-only）
    await writeFile(
      privatePath,
      JSON.stringify({
        commandGuards: [
          { id: 'r-override-priv', pattern: 'deploy', action: 'confirm', reason: 'from private' },
          { id: 'r-override-repo', pattern: 'push', action: 'confirm', reason: 'from private' },
          {
            id: 'r-disable-priv',
            pattern: 'chmod',
            action: 'confirm',
            reason: 'disabled by private',
            enabled: false,
          },
          { id: 'r-priv-only', pattern: 'sudo', action: 'deny', reason: 'private only' },
        ],
        codeRules: [
          {
            id: 'priv-no-console',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            severity: 'amber',
            reason: '私密规则禁止 console.log',
          },
        ],
      }),
      'utf8',
    );

    // 3. Repo（最高优先级：覆盖 r-override-repo，新增 r-repo-only）
    await writeFile(
      repoPath,
      JSON.stringify({
        commandGuards: [
          { id: 'r-override-repo', pattern: 'push --force', action: 'deny', reason: 'from repo' },
          { id: 'r-repo-only', pattern: 'publish', action: 'confirm', reason: 'repo only' },
        ],
      }),
      'utf8',
    );

    const merged = loadMergedPolicySync(repoDir, undefined, { homeDir: fakeHome });
    const byId = new Map(merged.commandGuards.map((r) => [r.id, r]));

    expect(byId.get('r-global')?.reason).toBe('global deny');
    expect(byId.get('r-override-priv')?.reason).toBe('from private');
    expect(byId.get('r-override-priv')?.action).toBe('confirm');
    expect(byId.get('r-override-repo')?.reason).toBe('from repo');
    expect(byId.get('r-override-repo')?.action).toBe('deny');
    expect(byId.has('r-disable-priv')).toBe(false);
    expect(byId.get('r-priv-only')?.reason).toBe('private only');
    expect(byId.get('r-repo-only')?.reason).toBe('repo only');
    expect(merged.codeRules).toHaveLength(1);
    expect(merged.codeRules[0]?.id).toBe('priv-no-console');

    // Repo 损坏 JSON 时容错，不影响 Global + Private Project
    await writeFile(repoPath, '{broken json', 'utf8');
    const degraded = loadMergedPolicySync(repoDir, undefined, { homeDir: fakeHome });
    expect(degraded.commandGuards.find((r) => r.id === 'r-override-repo')?.reason).toBe(
      'from private',
    );
  });

  it('FsPolicyEvaluator 支持 3 层异步合并、mtime 缓存与私密代码红线评估', async () => {
    const dir = await makeTempDir();
    const vigilRoot = path.join(dir, 'vigil-root');
    const repoDir = path.join(dir, 'repo');
    const srcDir = path.join(repoDir, 'src');
    await mkdir(srcDir, { recursive: true });
    await writeFile(path.join(srcDir, 'demo.ts'), 'console.log("debug");\n', 'utf8');

    const privatePath = privateProjectPolicyPath(repoDir, { vigilRoot });
    await mkdir(path.dirname(privatePath), { recursive: true });
    await writeFile(
      privatePath,
      JSON.stringify({
        codeRules: [
          {
            id: 'private-no-log',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            severity: 'red',
            reason: '私密规则：禁止遗留调试日志',
          },
        ],
      }),
      'utf8',
    );

    const evaluator = new FsPolicyEvaluator({
      globalPolicyPath: path.join(dir, 'missing-global.json'),
      vigilRoot,
    });

    const wave: WorkWave = {
      id: 'w-1',
      mode: 'single_turn',
      title: 't',
      summary: 's',
      userPrompt: 'u',
      agentTypes: ['pi'],
      startedAt: 1,
      isRunning: false,
      endedAt: 2,
      runningWorkerCount: 0,
      totalWorkerCount: 1,
      health: 'healthy',
      evidenceLevel: 'verified_pass',
      actionCount: 1,
      mutationCount: 1,
      verifyPassCount: 0,
      verifyFailCount: 0,
      touchedFiles: ['src/demo.ts'],
      inspectedFiles: [],
      primarySessionId: 's1',
      dominantPhase: 'editing',
      microSteps: [],
      workers: [],
    };

    const firstEval = await evaluator.evaluateWave(repoDir, wave);
    expect(firstEval?.ruleCount).toBe(1);
    expect(firstEval?.codeViolations).toHaveLength(1);
    expect(firstEval?.codeViolations[0]?.ruleId).toBe('private-no-log');

    // 更新 mtime 后缓存刷新：Repo 层无法禁用私密 red 红线，但可新增自己的规则
    const repoRulesPath = path.join(repoDir, '.agentpulse', 'rules.json');
    await mkdir(path.dirname(repoRulesPath), { recursive: true });
    await writeFile(
      repoRulesPath,
      JSON.stringify({
        codeRules: [
          {
            id: 'private-no-log',
            files: ['src/**'],
            forbidPattern: 'console\\.log',
            reason: 'disabled in repo',
            enabled: false,
          },
          {
            id: 'repo-no-eval',
            files: ['src/**'],
            forbidPattern: '\\beval\\(',
            severity: 'amber',
            reason: 'repo amber rule',
          },
        ],
      }),
      'utf8',
    );
    const future = new Date(Date.now() + 5000);
    await utimes(repoRulesPath, future, future);

    const secondPolicy = await evaluator.loadMergedPolicy(repoDir);
    expect(secondPolicy.codeRules.map((r) => r.id)).toEqual(['private-no-log', 'repo-no-eval']);
    expect(secondPolicy.codeRules[0]?.severity).toBe('red');
  });

  it('Pi Beacon 同步支持 3 层 commandGuards 合并与首轮私密手册轻量提示', async () => {
    const dir = await makeTempDir();
    const fakeHome = path.join(dir, 'home');
    const vigilRoot = path.join(fakeHome, '.vigil');
    const repoDir = path.join(dir, 'repo');
    await mkdir(path.join(fakeHome, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });

    const globalPath = path.join(fakeHome, '.agentpulse', 'rules.json');
    const privatePath = vigilProjectPolicyPath(repoDir, { vigilRoot });
    await mkdir(path.dirname(privatePath), { recursive: true });
    const repoPath = path.join(repoDir, '.agentpulse', 'rules.json');

    await writeFile(
      globalPath,
      JSON.stringify({
        commandGuards: [
          { id: 'g1', pattern: 'rm', action: 'deny', reason: 'global' },
          { id: 'g2', pattern: 'push', action: 'deny', reason: 'global' },
        ],
      }),
      'utf8',
    );
    await writeFile(
      privatePath,
      JSON.stringify({
        commandGuards: [
          { id: 'g2', pattern: 'push', action: 'confirm', reason: 'private' },
          { id: 'p1', pattern: 'sudo', action: 'deny', reason: 'private' },
        ],
      }),
      'utf8',
    );
    await writeFile(
      repoPath,
      JSON.stringify({
        commandGuards: [
          { id: 'g1', pattern: 'rm', action: 'deny', reason: 'disabled', enabled: false },
          { id: 'r1', pattern: 'publish', action: 'confirm', reason: 'repo' },
        ],
      }),
      'utf8',
    );

    // Repo 层强制 allowDowngrade: false，无法禁用全局规则 g1
    const guards = loadRepoCommandGuardsSync(repoDir, { homeDir: fakeHome, vigilRoot });
    expect(guards.map((g: { id: string }) => g.id)).toEqual(['g1', 'g2', 'p1', 'r1']);
    expect(guards.find((g: { id: string }) => g.id === 'g2')?.reason).toBe('private');

    // 私密项目手册首轮提示：兼容纯手工 markdown 内联，以及标准 vigil-rule 块内联与超长降级
    const handbookPath = vigilProjectHandbookPath(repoDir, { vigilRoot });
    await mkdir(path.dirname(handbookPath), { recursive: true });
    await writeFile(
      handbookPath,
      '# Project Rules\n<!-- vigil-rule:1 -->\nRule A\n<!-- vigil-rule:2 -->\nRule B\n',
      'utf8',
    );

    const hintPlain = buildPrivateProjectHandbookHintSync(repoDir, {
      homeDir: fakeHome,
      vigilRoot,
    });
    expect(hintPlain).toContain('[Vigil 项目手册]');
    expect(hintPlain).toContain('Rule A');
    expect(hintPlain).toContain('Rule B');
    expect(hintPlain).toContain('~/.vigil/handbook/projects/');

    // 标准 vigil-rule:start/end 块直接内联标题与正文，并剥离注释与来源元数据
    await writeFile(
      handbookPath,
      [
        '---',
        'managed_by: vigil',
        'scope: project',
        '---',
        '',
        '<!-- vigil-rule:start id=r1 source=沉淀工坊 topic=boundary at=2026-12-01T00:00:00.000Z -->',
        '### 严禁跳过类型检查',
        '- 交付前必须运行 npm run typecheck',
        '- *来源：沉淀工坊（2026-12-01）*',
        '<!-- vigil-rule:end -->',
        '',
        '<!-- vigil-rule:start id=r2 source=沉淀工坊 topic=trap at=2026-12-02T00:00:00.000Z -->',
        '### ESM 相对路径带后缀',
        '- 相对导入必须保留 .js 扩展名',
        '- *来源：沉淀工坊（2026-12-02）*',
        '<!-- vigil-rule:end -->',
      ].join('\n'),
      'utf8',
    );

    const hintInline = buildPrivateProjectHandbookHintSync(repoDir, {
      homeDir: fakeHome,
      vigilRoot,
    });
    expect(hintInline).toContain('当前项目有以下 2 条个人沉淀规范');
    expect(hintInline).toContain('- **严禁跳过类型检查**：交付前必须运行 npm run typecheck');
    expect(hintInline).toContain('- **ESM 相对路径带后缀**：相对导入必须保留 .js 扩展名');
    expect(hintInline).not.toContain('vigil-rule:start');
    expect(hintInline).not.toContain('*来源：');

    // 通过 VIGIL_HOME 沙盒测试 before_agent_start 钩子：首轮注入，次轮返回 undefined，shutdown 后重置
    process.env.VIGIL_HOME = vigilRoot;
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon({
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      registerTool: () => undefined,
    });

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-handbook-sess',
        getSessionFile: () => '/tmp/pi-handbook-sess.jsonl',
        getCwd: () => repoDir,
      },
    };
    const beforeStart = handlers.get('before_agent_start')!;
    const firstTurn = beforeStart({ prompt: 'hi', systemPrompt: 'sys' }, ctx) as
      | { message?: { customType?: string; content?: string; display?: boolean } }
      | undefined;
    expect(firstTurn?.message?.customType).toBe('vigil-project-handbook');
    expect(firstTurn?.message?.display).toBe(false);
    expect(firstTurn?.message?.content).toContain('严禁跳过类型检查');
    expect(firstTurn?.message?.content).toContain('ESM 相对路径带后缀');

    const secondTurn = beforeStart({ prompt: 'follow up', systemPrompt: 'sys' }, ctx);
    expect(secondTurn).toBeUndefined();

    // session_shutdown 后新会话再次首轮提示
    handlers.get('session_shutdown')?.({ reason: 'done' }, ctx);
    const afterRestart = beforeStart({ prompt: 'new turn', systemPrompt: 'sys' }, ctx) as
      | { message?: { content?: string } }
      | undefined;
    expect(afterRestart?.message?.content).toContain('严禁跳过类型检查');

    // 超出 6 条规则时降级为标题清单 + 路径
    const overflowBlocks = Array.from({ length: 8 }, (_, idx) =>
      [
        `<!-- vigil-rule:start id=o${idx + 1} source=沉淀工坊 topic=workflow at=2026-12-03T00:00:00.000Z -->`,
        `### 溢出标题_${idx + 1}`,
        `- 溢出正文_${idx + 1}`,
        '- *来源：沉淀工坊（2026-12-03）*',
        '<!-- vigil-rule:end -->',
      ].join('\n'),
    ).join('\n\n');
    await writeFile(handbookPath, overflowBlocks, 'utf8');
    const hintOverflow = buildPrivateProjectHandbookHintSync(repoDir, {
      homeDir: fakeHome,
      vigilRoot,
    });
    expect(hintOverflow).toContain('[Vigil 项目手册] 本项目有 8 条个人沉淀规范（超出首轮内联上限，改码前按需查阅');
    expect(hintOverflow).toContain('- 溢出标题_1');
    expect(hintOverflow).not.toContain('溢出正文_1');
  });

  it('evaluateCommandGuards 忽略裸 # 注释与 --comment/--reason/--label，不误伤正常字符并仍拦截真实执行', () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      codeRules: [],
      deliveryContracts: [],
      commandGuards: [
        {
          id: 'deny-force-push',
          pattern: '\\bgit\\s+push\\b[^\\n]*(?:--force\\b|--force-with-lease\\b|-f\\b)',
          action: 'deny',
          reason: '禁止强推',
        },
        {
          id: 'no-git-commit-push',
          pattern: '\\bgit\\s+(?:commit|push)\\b',
          action: 'confirm',
          reason: '禁止擅自 commit/push',
        },
        {
          id: 'deny-rm-rf',
          pattern: '\\brm\\s+-rf\\b',
          action: 'deny',
          reason: '禁止 rm -rf',
        },
      ],
    };

    expect(evaluateCommandGuards('# 不要 git push -f\ngit status', policy)).toBeUndefined();
    expect(evaluateCommandGuards('git status # 勿执行 rm -rf /', policy)).toBeUndefined();
    expect(evaluateCommandGuards('# $(git push -f)\ngit status', policy)).toBeUndefined();
    expect(
      evaluateCommandGuards(
        'gh pr comment --comment "avoid git push" --reason "no rm -rf" --label "git push"',
        policy,
      ),
    ).toBeUndefined();
    expect(
      evaluateCommandGuards('echo ${#HOME} && echo foo#bar && git status', policy),
    ).toBeUndefined();

    expect(evaluateCommandGuards('git commit -m "fix #123"', policy)?.rule.id).toBe(
      'no-git-commit-push',
    );
    expect(evaluateCommandGuards('# comment\ngit push --force', policy)?.rule.id).toBe(
      'deny-force-push',
    );
    expect(evaluateCommandGuards('echo "$(git push -f)"', policy)?.rule.id).toBe(
      'deny-force-push',
    );
  });
});
