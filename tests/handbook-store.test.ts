import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FsHandbookStore,
  PROJECT_HANDBOOK_INLINE_MAX_CHARS,
  PROJECT_HANDBOOK_INLINE_MAX_RULES,
  buildPrivateProjectHandbookHintSync,
} from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  computeVigilProjectSlug,
  vigilHandbookDir,
  vigilHandbookSkillPath,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
} from '../src/adapters/managed-artifacts/paths.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleDshHook } from '../src/app/dsh-hook.js';
import { handleWorkBuddyHook } from '../src/app/workbuddy-hook.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-handbook-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('FsHandbookStore', () => {
  it('supports idempotent upsert, topic migration, removeRule cleanup, and SKILL.md index generation', async () => {
    const homeDir = await makeTempDir();
    const repoDir = path.join(homeDir, 'work', 'demo-repo');
    await mkdir(repoDir, { recursive: true });

    const store = new FsHandbookStore({ homeDir });

    // 1) Upsert global & project rules
    const globalRule = await store.upsertRule({
      id: 'rule-global-1',
      title: 'ESM 相对导入必须带 .js',
      body: 'TypeScript NodeNext 模块的相对导入路径必须显式保留 .js 扩展名',
      scope: 'global',
      topic: 'boundary',
      origin: '沉淀工坊',
      evidence: '3 个会话',
      createdAt: Date.UTC(2026, 11, 1, 8, 0, 0),
    });

    expect(globalRule.scope).toBe('global');
    expect(globalRule.topic).toBe('boundary');
    expect(existsSync(globalRule.filePath)).toBe(true);

    const projectRule = await store.upsertRule({
      id: 'rule-proj-1',
      title: '改完运行 typecheck',
      body: '提交前执行 npm run typecheck 验证',
      scope: 'project',
      topic: 'workflow',
      origin: '沉淀工坊',
      evidence: '2 个会话',
      projectName: 'demo-repo',
      projectCwd: repoDir,
      createdAt: Date.UTC(2026, 11, 2, 9, 0, 0),
    });

    expect(projectRule.filePath).toBe(vigilProjectHandbookPath(repoDir, { homeDir }));
    expect(existsSync(projectRule.filePath)).toBe(true);

    // Check meta.json written for project
    const metaPath = vigilProjectMetaPath(repoDir, { homeDir });
    expect(existsSync(metaPath)).toBe(true);
    const metaJson = JSON.parse(await readFile(metaPath, 'utf8')) as {
      repoRoot: string;
      projectName: string;
      slug: string;
    };
    expect(metaJson.projectName).toBe('demo-repo');
    expect(metaJson.slug).toBe(computeVigilProjectSlug(repoDir));

    // Check YAML frontmatter + anchor format
    const projMarkdown = await readFile(projectRule.filePath, 'utf8');
    expect(projMarkdown).toContain('managed_by: vigil');
    expect(projMarkdown).toContain('scope: project');
    expect(projMarkdown).toContain('<!-- vigil-rule:start id=rule-proj-1 source=沉淀工坊 topic=workflow');
    expect(projMarkdown).toContain('*来源：沉淀工坊（2 个会话 · 2026-12-02）*');

    // 2) Idempotent update on same ID
    await store.upsertRule({
      id: 'rule-global-1',
      title: 'ESM 相对导入必须带 .js（更新）',
      body: '所有 TS ESM 相对路径严禁省略 .js 扩展名',
      scope: 'global',
      topic: 'boundary',
      origin: '沉淀工坊',
      evidence: '4 个会话',
      createdAt: Date.UTC(2026, 11, 3, 10, 0, 0),
    });

    const listedAfterUpdate = await store.listRules();
    expect(listedAfterUpdate).toHaveLength(2);
    const updatedGlobal = listedAfterUpdate.find((r) => r.id === 'rule-global-1');
    expect(updatedGlobal?.title).toBe('ESM 相对导入必须带 .js（更新）');
    expect(updatedGlobal?.body).toContain('严禁省略 .js 扩展名');

    // 3) Check SKILL.md progressive disclosure index
    const skillPath = vigilHandbookSkillPath({ homeDir });
    expect(existsSync(skillPath)).toBe(true);
    const skillContent = await readFile(skillPath, 'utf8');
    expect(skillContent).toContain('name: vigil-handbook');
    expect(skillContent).toContain('managed_by: vigil');
    const frontmatterMatch = /^---\n([\s\S]*?)\n---/u.exec(skillContent);
    expect(frontmatterMatch?.[1]).toContain('全局渐进披露');
    expect(frontmatterMatch?.[1]).not.toContain('demo-repo');
    expect(skillContent).toContain('项目级规范已由 Vigil Hook 按当前工作区自动内联激活');
    expect(skillContent).toContain('rules/boundary.md');
    expect(skillContent).toContain(`projects/${computeVigilProjectSlug(repoDir)}.md`);
    expect(skillContent).toContain('demo-repo');

    // 4) Move rule-global-1 to trap topic -> old boundary.md should be removed automatically
    await store.upsertRule({
      id: 'rule-global-1',
      title: 'ESM 相对导入必须带 .js（迁移）',
      body: '避免遗漏 .js 后缀导致运行时 ERR_MODULE_NOT_FOUND',
      scope: 'global',
      topic: 'trap',
      origin: '沉淀工坊',
      createdAt: Date.UTC(2026, 11, 3, 11, 0, 0),
    });
    expect(existsSync(globalRule.filePath)).toBe(false);
    expect(await store.listRules()).toHaveLength(2);

    // 5) removeRule deletes empty files and rebuilds SKILL.md
    const removed1 = await store.removeRule('rule-proj-1');
    expect(removed1.removed).toBe(true);
    expect(existsSync(projectRule.filePath)).toBe(false);

    const removed2 = await store.removeRule('rule-global-1');
    expect(removed2.removed).toBe(true);
    expect(await store.listRules()).toHaveLength(0);

    // Removing non-existent rule is idempotent no-op
    const removedMissing = await store.removeRule('not-exists');
    expect(removedMissing.removed).toBe(false);

    const emptySkill = await readFile(skillPath, 'utf8');
    expect(emptySkill).toContain('暂无全局规范');
    expect(emptySkill).toContain('暂无项目级私密规范');
  });

  it('distributes symlinks only to existing agent dirs, preserves user dirs, and uninstalls cleanly', async () => {
    const homeDir = await makeTempDir();
    // Create .agents and .claude only (NOT .workbuddy)
    const agentsDir = path.join(homeDir, '.agents');
    const claudeDir = path.join(homeDir, '.claude');
    await mkdir(agentsDir, { recursive: true });
    await mkdir(path.join(claudeDir, 'skills', 'vigil-handbook'), { recursive: true });
    // Put a user-owned file inside .claude/skills/vigil-handbook to verify we NEVER overwrite
    const userFile = path.join(claudeDir, 'skills', 'vigil-handbook', 'custom.md');
    await writeFile(userFile, 'user owned', 'utf8');

    const store = new FsHandbookStore({ homeDir });
    await store.upsertRule({
      id: 'r1',
      title: '测试规则',
      body: '测试内容',
      scope: 'global',
      topic: 'context',
      origin: 'manual',
    });

    const statuses = await store.inspectSkillSymlinks();
    const agentsStatus = statuses.find((s) => s.hostId === 'agents');
    const claudeStatus = statuses.find((s) => s.hostId === 'claude');
    const wbStatus = statuses.find((s) => s.hostId === 'workbuddy');

    // .agents linked
    expect(agentsStatus?.linked).toBe(true);
    expect(lstatSync(agentsStatus!.linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(agentsStatus!.linkPath)).toBe(vigilHandbookDir({ homeDir }));

    // .claude NOT overwritten (user directory preserved)
    expect(claudeStatus?.linked).toBe(false);
    expect(lstatSync(claudeStatus!.linkPath).isSymbolicLink()).toBe(false);
    expect(await readFile(userFile, 'utf8')).toBe('user owned');

    // .workbuddy NOT created since ~/.workbuddy did not exist
    expect(wbStatus?.linked).toBe(false);
    expect(existsSync(path.join(homeDir, '.workbuddy'))).toBe(false);

    // Also verify foreign symlink is not overwritten or removed
    const foreignTarget = await makeTempDir('vigil-foreign-');
    await mkdir(path.join(homeDir, '.workbuddy', 'skills'), { recursive: true });
    const wbForeignLink = path.join(homeDir, '.workbuddy', 'skills', 'vigil-handbook');
    await symlink(foreignTarget, wbForeignLink, 'dir');

    const resynced = await store.syncSkillSymlinks();
    expect(resynced.find((s) => s.hostId === 'workbuddy')?.linked).toBe(false);
    expect(readlinkSync(wbForeignLink)).toBe(foreignTarget);

    // removeAllSkillSymlinks removes only Vigil symlink
    const removedLinks = await store.removeAllSkillSymlinks();
    expect(removedLinks).toEqual([agentsStatus!.linkPath]);
    expect(existsSync(agentsStatus!.linkPath)).toBe(false);
    expect(existsSync(userFile)).toBe(true);
    expect(readlinkSync(wbForeignLink)).toBe(foreignTarget);
  });

  it('builds project hint and injects lightweight SessionStart additionalContext across Claude/WorkBuddy/DSH/Codex hooks', async () => {
    const homeDir = await makeTempDir();
    const repoDir = path.join(homeDir, 'repo-hook-test');
    await mkdir(repoDir, { recursive: true });

    // No handbook yet -> undefined and hooks output {}
    expect(buildPrivateProjectHandbookHintSync(repoDir, { homeDir })).toBeUndefined();

    const emptyClaude = await handleClaudeHook(
      { hook_event_name: 'SessionStart', session_id: 's1', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(emptyClaude).toEqual({});

    const emptyCodex = await handleCodexHook(
      { hook_event_name: 'SessionStart', session_id: 's1', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(emptyCodex).toEqual({});

    // Add 2 project rules
    const store = new FsHandbookStore({ homeDir });
    await store.upsertRule({
      id: 'p1',
      title: '规范一',
      body: '内容一',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'repo-hook-test',
      projectCwd: repoDir,
    });
    await store.upsertRule({
      id: 'p2',
      title: '规范二',
      body: '内容二',
      scope: 'project',
      topic: 'trap',
      origin: '沉淀工坊',
      projectName: 'repo-hook-test',
      projectCwd: repoDir,
    });

    const hint = store.buildProjectHintSync(repoDir);
    expect(hint).toBeDefined();
    expect(hint).toContain('[Vigil 项目手册] 当前项目有以下 2 条个人沉淀规范（仅对本项目生效，来源：');
    expect(hint).toContain('~/.vigil/handbook/projects/');
    expect(hint).toContain('- **规范一**：内容一');
    expect(hint).toContain('- **规范二**：内容二');
    expect(hint).not.toContain('vigil-rule:start');
    expect(hint).not.toContain('*来源：');

    const claudeRes = await handleClaudeHook(
      { hook_event_name: 'SessionStart', session_id: 's1', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(claudeRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: hint,
      },
    });

    const wbRes = await handleWorkBuddyHook(
      { hook_event_name: 'SessionStart', session_id: 's2', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(wbRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: hint,
      },
    });

    const dshRes = await handleDshHook(
      { hook_event_name: 'SessionStart', session_id: 's3', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(dshRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: hint,
      },
    });

    const codexRes = await handleCodexHook(
      { hook_event_name: 'SessionStart', session_id: 's4', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(codexRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: hint,
      },
    });

    // Non-SessionStart events are unaffected
    const userPromptRes = await handleClaudeHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: repoDir },
      { sendBeacon: async () => true, homeDir },
    );
    expect(userPromptRes).toEqual({});
  });

  it('degrades oversized project handbooks (>6 rules or >1200 chars) to title index + path and isolates projects by cwd', async () => {
    const homeDir = await makeTempDir();
    const repoMany = path.join(homeDir, 'repo-many-rules');
    const repoLong = path.join(homeDir, 'repo-long-body');
    const repoEmpty = path.join(homeDir, 'repo-no-handbook');
    await mkdir(repoMany, { recursive: true });
    await mkdir(repoLong, { recursive: true });
    await mkdir(repoEmpty, { recursive: true });

    const store = new FsHandbookStore({ homeDir });
    const totalRules = PROJECT_HANDBOOK_INLINE_MAX_RULES + 3; // 9 条
    const longTitle = '这是一个超过六十个字符限制的规范标题用于验证降级标题索引在超出上限时会被截断而不是直接撑爆首轮上下文';
    for (let i = 1; i <= totalRules; i += 1) {
      await store.upsertRule({
        id: `many-${i}`,
        title: i === 1 ? longTitle : `规则标题_${i}`,
        body: `规则正文_${i}`,
        scope: 'project',
        topic: 'workflow',
        origin: '沉淀工坊',
        projectName: 'repo-many-rules',
        projectCwd: repoMany,
      });
    }

    const manyHint = buildPrivateProjectHandbookHintSync(repoMany, { homeDir });
    expect(manyHint).toBeDefined();
    expect(manyHint).toContain(
      `[Vigil 项目手册] 本项目有 ${totalRules} 条个人沉淀规范（超出首轮内联上限，改码前按需查阅`,
    );
    expect(manyHint).toContain('（其余 1 条详见上述文件）');
    expect(manyHint).toContain('规则标题_8');
    expect(manyHint).not.toContain('规则标题_9');
    expect(manyHint).not.toContain('规则正文_1');
    const firstBulletLine = manyHint!.split('\n').find((line) => line.startsWith('- '));
    expect(firstBulletLine).toBeDefined();
    expect(firstBulletLine!.slice(2).length).toBeLessThanOrEqual(60);

    // 2 条但正文总长 > 1200 字：同样降级为标题索引，且总条数 <= 8 不附加“其余 M 条”尾行
    const longBody = '细节约束_'.repeat(160);
    expect(longBody.length * 2).toBeGreaterThan(PROJECT_HANDBOOK_INLINE_MAX_CHARS);
    await store.upsertRule({
      id: 'long-1',
      title: '超长正文规范A',
      body: longBody,
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'repo-long-body',
      projectCwd: repoLong,
    });
    await store.upsertRule({
      id: 'long-2',
      title: '超长正文规范B',
      body: longBody,
      scope: 'project',
      topic: 'trap',
      origin: '沉淀工坊',
      projectName: 'repo-long-body',
      projectCwd: repoLong,
    });

    const longHint = buildPrivateProjectHandbookHintSync(repoLong, { homeDir });
    expect(longHint).toBeDefined();
    expect(longHint).toContain('[Vigil 项目手册] 本项目有 2 条个人沉淀规范（超出首轮内联上限，改码前按需查阅');
    expect(longHint).toContain('- 超长正文规范A');
    expect(longHint).toContain('- 超长正文规范B');
    expect(longHint).not.toContain('细节约束_');
    expect(longHint).not.toContain('其余');

    // 严格按 cwd 隔离项目：repoMany 看不到 repoLong 的规则，repoEmpty 返回 undefined
    expect(manyHint).not.toContain('超长正文规范A');
    expect(longHint).not.toContain('规则标题_2');
    expect(buildPrivateProjectHandbookHintSync(repoEmpty, { homeDir })).toBeUndefined();
  });
});
