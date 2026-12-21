import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildDowngradeL1RuleFromSkill,
  listExecutableSkillsSync,
  listProjectExecutableSkillsSync,
  removeAllExecutableSkillSymlinks,
  removeExecutableSkill,
  resolveGitDir,
  setExecutableSkillDeliveryGateSync,
  writeExecutableSkillSync,
} from '../../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import {
  vigilManagedSkillDir,
  vigilManagedSkillMdPath,
} from '../../src/adapters/managed-artifacts/paths.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-skill-store-'): Promise<string> {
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

describe('FsExecutableSkillStore (project-scoped zero-repo-pollution + legacy cleanup)', () => {
  it('writes project-scoped skill solely under ~/.vigil/skills without repo symlinks, .git/info/exclude edits, or global host pollution', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-git-repo-');

    // Pre-existing global host skill dirs must NOT receive project-scoped skills
    const globalAgentsSkills = path.join(home, '.agents', 'skills');
    const globalClaudeSkills = path.join(home, '.claude', 'skills');
    await mkdir(globalAgentsSkills, { recursive: true });
    await mkdir(globalClaudeSkills, { recursive: true });

    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    const originalUserExclude = '# user-owned exclude rules\n*.log\n.DS_Store\n';
    await mkdir(path.dirname(excludePath), { recursive: true });
    await writeFile(excludePath, originalUserExclude, 'utf8');

    const res = writeExecutableSkillSync(
      {
        slug: 'repo-verify',
        assetId: 'asset-repo-verify',
        title: 'Repo Verify',
        description: 'Run repo verification',
        projectName: 'sample-repo',
        projectCwd: repoDir,
        steps: ['npm run typecheck', 'npx vitest run'],
      },
      { homeDir: home },
    );

    expect(res.scope).toBe('project');
    expect(res.excludedInGitInfo).toBe(false);
    expect(res.createdSymlinks).toEqual([]);
    expect(existsSync(res.skillMdPath)).toBe(true);
    expect(existsSync(res.scriptPath)).toBe(true);

    // No repo-local host directories or symlinks may be created
    expect(existsSync(path.join(repoDir, '.agents'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.claude'))).toBe(false);

    // Global host directories must remain untouched
    expect(existsSync(path.join(globalAgentsSkills, 'vigil-repo-verify'))).toBe(false);
    expect(existsSync(path.join(globalClaudeSkills, 'vigil-repo-verify'))).toBe(false);

    // Git working tree and .git/info/exclude must stay completely untouched
    const gitStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    expect(gitStatus).toBe('');

    const excludeAfter = await readFile(excludePath, 'utf8');
    expect(excludeAfter).toBe(originalUserExclude);
    expect(excludeAfter).not.toContain('# vigil-managed-skills');

    // Skill is discovered solely by scanning ~/.vigil/skills/ without repo symlinks
    expect(listExecutableSkillsSync({ homeDir: home }).map((s) => s.slug)).toEqual(['repo-verify']);
    expect(listProjectExecutableSkillsSync(repoDir, { homeDir: home }).map((s) => s.slug)).toEqual([
      'repo-verify',
    ]);

    // Idempotent re-write still keeps .git/info/exclude untouched and returns []
    const rewriteRes = writeExecutableSkillSync(
      {
        slug: 'repo-verify',
        assetId: 'asset-repo-verify',
        title: 'Repo Verify',
        description: 'Run repo verification',
        projectName: 'sample-repo',
        projectCwd: repoDir,
        steps: ['npm run typecheck', 'npx vitest run'],
      },
      { homeDir: home },
    );
    expect(rewriteRes.createdSymlinks).toEqual([]);
    expect(rewriteRes.excludedInGitInfo).toBe(false);
    expect(await readFile(excludePath, 'utf8')).toBe(originalUserExclude);
  });

  it('does not create symlinks in existing project host dirs (.claude), leaves user-owned entries intact, and cleans legacy symlinks on update', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-host-repo-');

    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    await mkdir(path.join(repoDir, '.claude'), { recursive: true });

    // Pre-existing user-owned dir in .gemini/skills/vigil-host-check must never be touched
    const userOwnedGeminiEntry = path.join(repoDir, '.gemini', 'skills', 'vigil-host-check');
    await mkdir(userOwnedGeminiEntry, { recursive: true });
    await writeFile(path.join(userOwnedGeminiEntry, 'README.md'), 'keep me\n', 'utf8');

    // Plant legacy Vigil symlinks + stale # vigil-managed-skills exclude block
    const skillDir = vigilManagedSkillDir('host-check', { homeDir: home });
    await mkdir(skillDir, { recursive: true });
    await mkdir(path.join(repoDir, '.agents', 'skills'), { recursive: true });
    await mkdir(path.join(repoDir, '.claude', 'skills'), { recursive: true });
    const legacyStdLink = path.join(repoDir, '.agents', 'skills', 'vigil-host-check');
    const legacyClaudeLink = path.join(repoDir, '.claude', 'skills', 'vigil-host-check');
    await symlink(skillDir, legacyStdLink, 'dir');
    await symlink(skillDir, legacyClaudeLink, 'dir');

    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    await mkdir(path.dirname(excludePath), { recursive: true });
    await writeFile(
      excludePath,
      '# user\n*.log\n\n# vigil-managed-skills:start\n.agents/skills/vigil-*\n.claude/skills/vigil-*\n# vigil-managed-skills:end\n',
      'utf8',
    );

    const res = writeExecutableSkillSync(
      {
        slug: 'host-check',
        assetId: 'asset-host-check',
        title: 'Host Check',
        description: 'Check zero repo symlinks and legacy cleanup',
        projectName: 'host-repo',
        projectCwd: repoDir,
        steps: ['npm run typecheck'],
      },
      { homeDir: home },
    );

    expect(res.createdSymlinks).toEqual([]);
    expect(res.excludedInGitInfo).toBe(false);
    expect(existsSync(legacyStdLink)).toBe(false);
    expect(existsSync(legacyClaudeLink)).toBe(false);
    expect(existsSync(path.join(repoDir, '.agents'))).toBe(false);

    // Absent host dirs must NOT be created
    expect(existsSync(path.join(repoDir, '.pi'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.codex'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.workbuddy'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.copilot'))).toBe(false);

    // Foreign entry in .gemini/skills/vigil-host-check must stay intact
    expect(lstatSync(userOwnedGeminiEntry).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(userOwnedGeminiEntry, 'README.md'), 'utf8')).toBe('keep me\n');

    // Stale exclude block cleaned while preserving user rules
    const excludeContent = await readFile(excludePath, 'utf8');
    expect(excludeContent).toBe('# user\n*.log\n');
    expect(excludeContent).not.toContain('# vigil-managed-skills');
  });

  it('handles non-git project directory without creating .agents or .git and discovers skill from ~/.vigil/skills', async () => {
    const home = await makeTempDir('vigil-home-');
    const plainDir = await makeTempDir('vigil-plain-dir-');

    expect(resolveGitDir(plainDir)).toBeUndefined();

    const res = writeExecutableSkillSync(
      {
        slug: 'plain-check',
        assetId: 'asset-plain',
        title: 'Plain Dir Check',
        description: 'Run check in non-git dir',
        projectName: 'plain-dir',
        projectCwd: plainDir,
        steps: ['npm test'],
      },
      { homeDir: home },
    );

    expect(res.scope).toBe('project');
    expect(res.excludedInGitInfo).toBe(false);
    expect(res.createdSymlinks).toEqual([]);
    expect(existsSync(path.join(plainDir, '.agents'))).toBe(false);
    expect(existsSync(path.join(plainDir, '.git'))).toBe(false);
    expect(listProjectExecutableSkillsSync(plainDir, { homeDir: home }).map((s) => s.slug)).toEqual([
      'plain-check',
    ]);
  });

  it('resolves git worktree (.git file with gitdir:) and cleans any stale exclude block without writing new rules', async () => {
    const home = await makeTempDir('vigil-home-');
    const workspace = await makeTempDir('vigil-wt-');
    const mainRepo = path.join(workspace, 'main');
    const worktreeRepo = path.join(workspace, 'feature-wt');

    await mkdir(mainRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init', '-q'], { cwd: mainRepo });
    execFileSync('git', ['worktree', 'add', '-q', worktreeRepo, '-b', 'feat/wt-test'], {
      cwd: mainRepo,
    });

    expect(lstatSync(path.join(worktreeRepo, '.git')).isFile()).toBe(true);
    const resolved = resolveGitDir(worktreeRepo);
    expect(resolved).toBeDefined();

    // Pre-seed stale exclude block in worktree gitdir to confirm cleanup on write
    const wtExcludePath = path.join(resolved!, 'info', 'exclude');
    await mkdir(path.dirname(wtExcludePath), { recursive: true });
    await writeFile(
      wtExcludePath,
      '# wt user rule\n*.bak\n\n# vigil-managed-skills:start\n.agents/skills/vigil-*\n# vigil-managed-skills:end\n',
      'utf8',
    );

    const res = writeExecutableSkillSync(
      {
        slug: 'wt-verify',
        assetId: 'asset-wt',
        title: 'Worktree Verify',
        description: 'Verify worktree',
        projectName: 'feature-wt',
        projectCwd: worktreeRepo,
        steps: ['npm run typecheck'],
      },
      { homeDir: home },
    );

    expect(res.scope).toBe('project');
    expect(res.createdSymlinks).toEqual([]);
    expect(res.excludedInGitInfo).toBe(false);
    expect(existsSync(path.join(worktreeRepo, '.agents'))).toBe(false);

    const excludeContent = await readFile(wtExcludePath, 'utf8');
    expect(excludeContent).toBe('# wt user rule\n*.bak\n');
    expect(excludeContent).not.toContain('vigil-managed-skills');

    const wtStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: worktreeRepo,
      encoding: 'utf8',
    });
    expect(wtStatus).toBe('');

    // Also verify synthetic gitdir file without commondir (e.g. submodule layout)
    const syntheticRepo = path.join(workspace, 'synthetic');
    const syntheticGitDir = path.join(workspace, 'custom-gitdir');
    await mkdir(syntheticRepo, { recursive: true });
    await mkdir(syntheticGitDir, { recursive: true });
    await writeFile(path.join(syntheticRepo, '.git'), `gitdir: ../custom-gitdir\n`, 'utf8');
    expect(resolveGitDir(syntheticRepo)).toBe(path.resolve(syntheticGitDir));

    const synthRes = writeExecutableSkillSync(
      {
        slug: 'synth-verify',
        assetId: 'asset-synth',
        title: 'Synthetic Verify',
        description: 'Verify synthetic gitdir',
        projectName: 'synthetic',
        projectCwd: syntheticRepo,
        steps: ['npm test'],
      },
      { homeDir: home },
    );
    expect(synthRes.createdSymlinks).toEqual([]);
    expect(synthRes.excludedInGitInfo).toBe(false);
    expect(existsSync(path.join(syntheticGitDir, 'info', 'exclude'))).toBe(false);
  });

  it('removeExecutableSkill & removeAllExecutableSkillSymlinks clean legacy project links, legacy global links, skillDir, and empty exclude block', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-cleanup-repo-');

    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    await mkdir(path.join(repoDir, '.claude'), { recursive: true });

    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    await mkdir(path.dirname(excludePath), { recursive: true });
    await writeFile(excludePath, '# user rule\n*.tmp\n', 'utf8');

    // Create a legacy global symlink before upgrading to project-scoped skill
    const skillDir = vigilManagedSkillDir('legacy-cleanup', { homeDir: home });
    await mkdir(skillDir, { recursive: true });
    const legacyGlobalDir = path.join(home, '.agents', 'skills');
    await mkdir(legacyGlobalDir, { recursive: true });
    const legacyGlobalLink = path.join(legacyGlobalDir, 'vigil-legacy-cleanup');
    await symlink(skillDir, legacyGlobalLink, 'dir');

    // Writing project-scoped skill auto-cleans legacy global symlink
    writeExecutableSkillSync(
      {
        slug: 'legacy-cleanup',
        assetId: 'asset-legacy',
        title: 'Legacy Cleanup',
        description: 'Upgrade from global to project',
        projectName: 'cleanup-repo',
        projectCwd: repoDir,
        steps: ['npm run typecheck'],
      },
      { homeDir: home },
    );
    expect(existsSync(legacyGlobalLink)).toBe(false);

    // Manually re-plant legacy global & project symlinks + exclude block to verify removeExecutableSkill cleans them
    await symlink(skillDir, legacyGlobalLink, 'dir');
    await mkdir(path.join(repoDir, '.agents', 'skills'), { recursive: true });
    await mkdir(path.join(repoDir, '.claude', 'skills'), { recursive: true });
    await symlink(skillDir, path.join(repoDir, '.agents', 'skills', 'vigil-legacy-cleanup'), 'dir');
    await symlink(skillDir, path.join(repoDir, '.claude', 'skills', 'vigil-legacy-cleanup'), 'dir');

    writeExecutableSkillSync(
      {
        slug: 'second-skill',
        assetId: 'asset-second',
        title: 'Second Skill',
        description: 'Keep exclude block until last legacy link removed',
        projectName: 'cleanup-repo',
        projectCwd: repoDir,
        steps: ['npx vitest run'],
      },
      { homeDir: home },
    );
    const secondSkillDir = vigilManagedSkillDir('second-skill', { homeDir: home });
    await symlink(secondSkillDir, path.join(repoDir, '.agents', 'skills', 'vigil-second-skill'), 'dir');
    await writeFile(
      excludePath,
      '# user rule\n*.tmp\n\n# vigil-managed-skills:start\n.agents/skills/vigil-*\n.claude/skills/vigil-*\n# vigil-managed-skills:end\n',
      'utf8',
    );

    const removeFirst = removeExecutableSkill('legacy-cleanup', { homeDir: home });
    expect(removeFirst.removed).toBe(true);
    expect(existsSync(skillDir)).toBe(false);
    expect(existsSync(legacyGlobalLink)).toBe(false);
    expect(existsSync(path.join(repoDir, '.agents', 'skills', 'vigil-legacy-cleanup'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.claude', 'skills', 'vigil-legacy-cleanup'))).toBe(false);

    // Exclude block must STILL exist because legacy second-skill symlink is still present
    const excludeWhileOneRemains = await readFile(excludePath, 'utf8');
    expect(excludeWhileOneRemains).toContain('# vigil-managed-skills:start');
    expect(excludeWhileOneRemains).toContain('.agents/skills/vigil-*');

    // Remove the last skill -> exclude block must be removed cleanly while preserving user rules
    const removeSecond = removeExecutableSkill('second-skill', { homeDir: home });
    expect(removeSecond.removed).toBe(true);
    expect(existsSync(path.join(repoDir, '.agents', 'skills', 'vigil-second-skill'))).toBe(false);

    const excludeAfterAllRemoved = await readFile(excludePath, 'utf8');
    expect(excludeAfterAllRemoved).toBe('# user rule\n*.tmp\n');
    expect(excludeAfterAllRemoved).not.toContain('# vigil-managed-skills:start');

    // Re-create skill + plant legacy symlinks and test removeAllExecutableSkillSymlinks (keeps skillDir, removes links + exclude block)
    writeExecutableSkillSync(
      {
        slug: 'unlink-all-test',
        assetId: 'asset-unlink-all',
        title: 'Unlink All Test',
        description: 'Unlink legacy project and global links',
        projectName: 'cleanup-repo',
        projectCwd: repoDir,
        steps: ['npm test'],
      },
      { homeDir: home },
    );
    const unlinkAllDir = vigilManagedSkillDir('unlink-all-test', { homeDir: home });
    await mkdir(path.join(repoDir, '.agents', 'skills'), { recursive: true });
    await mkdir(path.join(repoDir, '.claude', 'skills'), { recursive: true });
    await symlink(unlinkAllDir, path.join(repoDir, '.agents', 'skills', 'vigil-unlink-all-test'), 'dir');
    await symlink(unlinkAllDir, path.join(repoDir, '.claude', 'skills', 'vigil-unlink-all-test'), 'dir');
    await writeFile(
      excludePath,
      '# user rule\n*.tmp\n\n# vigil-managed-skills:start\n.agents/skills/vigil-*\n.claude/skills/vigil-*\n# vigil-managed-skills:end\n',
      'utf8',
    );

    const unlinked = removeAllExecutableSkillSymlinks({ homeDir: home });
    expect(unlinked).toContain(path.join(repoDir, '.agents', 'skills', 'vigil-unlink-all-test'));
    expect(unlinked).toContain(path.join(repoDir, '.claude', 'skills', 'vigil-unlink-all-test'));
    expect(existsSync(unlinkAllDir)).toBe(true);
    expect(await readFile(excludePath, 'utf8')).toBe('# user rule\n*.tmp\n');
  });

  it('renders scope, triggerHint, step descriptions, and failureHint into SKILL.md', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-md-repo-');

    const res = writeExecutableSkillSync(
      {
        slug: 'rich-md',
        assetId: 'asset-rich-md',
        title: 'Rich Markdown Skill',
        description: 'Verify rich SKILL.md template',
        projectName: 'md-repo',
        projectCwd: repoDir,
        triggerHint: '修改核心领域逻辑或发布前执行全量验证时触发。',
        failureHint: '若 typecheck 报错，请先检查相对路径是否缺少 `.js` 扩展名。',
        steps: [
          { command: 'npm run typecheck', description: '运行 TypeScript 严格类型检查' },
          { command: 'npx vitest run', description: '执行单元测试套件' },
        ],
      },
      { homeDir: home },
    );

    const mdContent = await readFile(res.skillMdPath, 'utf8');
    expect(mdContent).toContain('scope: project');
    expect(mdContent).toContain('## 适用场景与触发条件');
    expect(mdContent).toContain('修改核心领域逻辑或发布前执行全量验证时触发。');
    expect(mdContent).toContain('## 执行方式');
    expect(mdContent).toContain('bash ./scripts/run.sh --dry-run');
    expect(mdContent).toContain('## 固化步骤表');
    expect(mdContent).toContain('运行 TypeScript 严格类型检查');
    expect(mdContent).toContain('执行单元测试套件');
    expect(mdContent).toContain('## 失败排查与注意事项');
    expect(mdContent).toContain('若 typecheck 报错，请先检查相对路径是否缺少 `.js` 扩展名。');

    const listed = listExecutableSkillsSync({ homeDir: home });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.scope).toBe('project');
    expect(listed[0]?.fileScopes).toEqual([]);
    expect(listed[0]?.deliveryGateEnabled).toBe(false);
    expect(listed[0]?.steps).toEqual(['npm run typecheck', 'npx vitest run']);
    expect(listed[0]?.triggerHint).toBe('修改核心领域逻辑或发布前执行全量验证时触发。');
    expect(listed[0]?.failureHint).toBe('若 typecheck 报错，请先检查相对路径是否缺少 `.js` 扩展名。');
  });

  it('persists fileScopes and deliveryGateEnabled and unescapes single quotes in run.sh steps', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-scope-repo-');

    const res = writeExecutableSkillSync(
      {
        slug: 'scope-and-quotes',
        assetId: 'asset-scope-quotes',
        title: 'Swift & TS Verify',
        description: 'Verify with file scopes and quoted commands',
        projectName: 'scope-repo',
        projectCwd: repoDir,
        fileScopes: ['macos/**', 'src/**'],
        deliveryGateEnabled: true,
        triggerHint: '修改 macOS 或核心 TS 源码后触发。',
        failureHint: '若签名失败请检查本地自签证书。',
        steps: [
          "node -e \"console.log('it\\'s ok')\"",
          "printf '%s\\n' 'hello world'",
        ],
      },
      { homeDir: home },
    );

    const mdContent = await readFile(res.skillMdPath, 'utf8');
    expect(mdContent).toContain('file_scopes: "[\\"macos/**\\",\\"src/**\\"]"');
    expect(mdContent).toContain('delivery_gate: true');
    expect(mdContent).toContain('关联文件范围：`macos/**`、`src/**`');

    const listed = listExecutableSkillsSync({ homeDir: home });
    expect(listed).toHaveLength(1);
    const skill = listed[0]!;
    expect(skill.fileScopes).toEqual(['macos/**', 'src/**']);
    expect(skill.deliveryGateEnabled).toBe(true);
    expect(skill.steps).toEqual([
      "node -e \"console.log('it\\'s ok')\"",
      "printf '%s\\n' 'hello world'",
    ]);
    expect(skill.triggerHint).toBe('修改 macOS 或核心 TS 源码后触发。');
    expect(skill.failureHint).toBe('若签名失败请检查本地自签证书。');

    // Backward-compatible fallback for comma-separated file_scopes and missing delivery_gate
    const manualMdPath = vigilManagedSkillMdPath('scope-and-quotes', { homeDir: home });
    await writeFile(
      manualMdPath,
      [
        '---',
        'name: vigil-scope-and-quotes',
        'managed_by: vigil',
        'kind: executable_skill',
        'scope: project',
        'asset_id: asset-scope-quotes',
        'project_name: scope-repo',
        `project_cwd: ${JSON.stringify(repoDir)}`,
        'file_scopes: macos/**, packages/policy/**',
        'description: Fallback parsing check',
        '---',
        '',
        '# Swift & TS Verify',
        '',
        '关联文件范围：`macos/**`、`packages/policy/**`',
        '',
      ].join('\n'),
      'utf8',
    );
    const fallbackListed = listExecutableSkillsSync({ homeDir: home });
    expect(fallbackListed[0]?.fileScopes).toEqual(['macos/**', 'packages/policy/**']);
    expect(fallbackListed[0]?.deliveryGateEnabled).toBe(false);
    expect(fallbackListed[0]?.triggerHint).toBeUndefined();
    expect(fallbackListed[0]?.failureHint).toBeUndefined();
  });

  it('listProjectExecutableSkillsSync filters by canonical projectCwd and rejects invalid/empty paths', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoA = await makeTempDir('vigil-repo-a-');
    const repoB = await makeTempDir('vigil-repo-b-');
    const symlinkDir = await makeTempDir('vigil-link-parent-');
    const repoALink = path.join(symlinkDir, 'repo-a-alias');
    await symlink(repoA, repoALink, 'dir');

    writeExecutableSkillSync(
      {
        slug: 'skill-a',
        assetId: 'asset-a',
        title: 'Repo A Verify',
        description: 'Verify A',
        projectName: 'repo-a',
        projectCwd: repoA,
        steps: ['npm run typecheck'],
      },
      { homeDir: home },
    );

    writeExecutableSkillSync(
      {
        slug: 'skill-b',
        assetId: 'asset-b',
        title: 'Repo B Verify',
        description: 'Verify B',
        projectName: 'repo-b',
        projectCwd: repoB,
        steps: ['npx vitest run'],
      },
      { homeDir: home },
    );

    writeExecutableSkillSync(
      {
        slug: 'skill-global',
        assetId: 'asset-global',
        title: 'Global Skill',
        description: 'Global',
        projectName: 'global',
        steps: ['echo global'],
      },
      { homeDir: home },
    );

    const aSkills = listProjectExecutableSkillsSync(repoALink, { homeDir: home });
    expect(aSkills.map((s) => s.slug)).toEqual(['skill-a']);

    const bSkills = listProjectExecutableSkillsSync(repoB, { homeDir: home });
    expect(bSkills.map((s) => s.slug)).toEqual(['skill-b']);

    expect(listProjectExecutableSkillsSync('', { homeDir: home })).toEqual([]);
    expect(listProjectExecutableSkillsSync('   ', { homeDir: home })).toEqual([]);
    expect(listProjectExecutableSkillsSync(home, { homeDir: home })).toEqual([]);
    expect(
      listProjectExecutableSkillsSync(path.join(home, 'non-existent-repo'), { homeDir: home }),
    ).toEqual([]);
  });

  it('setExecutableSkillDeliveryGateSync toggles delivery_gate without touching body or scripts/run.sh', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-gate-repo-');

    const res = writeExecutableSkillSync(
      {
        slug: 'gate-toggle',
        assetId: 'asset-gate-toggle',
        title: 'Gate Toggle Skill',
        description: 'Toggle delivery gate',
        projectName: 'gate-repo',
        projectCwd: repoDir,
        fileScopes: ['src/**'],
        triggerHint: '修改 src 后触发',
        failureHint: '检查单测日志',
        steps: ['npm run typecheck', 'npx vitest run'],
      },
      { homeDir: home },
    );

    const scriptBefore = await readFile(res.scriptPath, 'utf8');
    const mdBefore = await readFile(res.skillMdPath, 'utf8');
    const bodyBefore = mdBefore.replace(/^---[\s\S]*?---\r?\n/u, '');

    const enableRes = setExecutableSkillDeliveryGateSync('gate-toggle', true, { homeDir: home });
    expect(enableRes.ok).toBe(true);
    expect(enableRes.skill?.deliveryGateEnabled).toBe(true);

    const mdAfterEnable = await readFile(res.skillMdPath, 'utf8');
    const bodyAfterEnable = mdAfterEnable.replace(/^---[\s\S]*?---\r?\n/u, '');
    expect(mdAfterEnable).toContain('delivery_gate: true');
    expect(bodyAfterEnable).toBe(bodyBefore);
    expect(await readFile(res.scriptPath, 'utf8')).toBe(scriptBefore);

    // Idempotent disable
    const disableRes = setExecutableSkillDeliveryGateSync('gate-toggle', false, { homeDir: home });
    expect(disableRes.ok).toBe(true);
    expect(disableRes.skill?.deliveryGateEnabled).toBe(false);
    expect(await readFile(res.skillMdPath, 'utf8')).toContain('delivery_gate: false');
    expect(await readFile(res.scriptPath, 'utf8')).toBe(scriptBefore);

    // Works when delivery_gate line was initially absent from frontmatter
    await writeFile(
      res.skillMdPath,
      mdBefore.replace(/^delivery_gate:.*\r?\n/mu, ''),
      'utf8',
    );
    const insertRes = setExecutableSkillDeliveryGateSync('gate-toggle', true, { homeDir: home });
    expect(insertRes.ok).toBe(true);
    expect(insertRes.skill?.deliveryGateEnabled).toBe(true);

    // Error cases
    expect(setExecutableSkillDeliveryGateSync('missing-skill', true, { homeDir: home }).ok).toBe(
      false,
    );
    expect(setExecutableSkillDeliveryGateSync('../bad-slug', true, { homeDir: home }).ok).toBe(
      false,
    );
  });

  it('buildDowngradeL1RuleFromSkill condenses L2 skill metadata into structured L1 rule', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-l1-repo-');

    writeExecutableSkillSync(
      {
        slug: 'downgrade-demo',
        assetId: 'asset-downgrade-demo',
        title: 'agentBuild · 编译验证工作流 (2 步)',
        description: 'Run build and tests',
        projectName: 'agentBuild',
        projectCwd: repoDir,
        fileScopes: ['src/**', 'packages/policy/**'],
        triggerHint: '修改核心代码或策略规则后执行。',
        failureHint: '确保相对导入带有 .js 扩展名。',
        steps: ['npm run typecheck', 'npx vitest run'],
      },
      { homeDir: home },
    );

    const skill = listExecutableSkillsSync({ homeDir: home })[0]!;
    const l1 = buildDowngradeL1RuleFromSkill(skill);

    expect(l1.title).toBe('agentBuild · 编译验证（由技能退化保留）');
    expect(l1.title.length).toBeLessThanOrEqual(60);
    expect(l1.body).toContain('- 适用改动范围：`src/**`、`packages/policy/**`');
    expect(l1.body).toContain('- 适用场景：修改核心代码或策略规则后执行。');
    expect(l1.body).toContain('- 关键检查步骤：');
    expect(l1.body).toContain('1. `npm run typecheck`');
    expect(l1.body).toContain('2. `npx vitest run`');
    expect(l1.body).toContain('- 排障要点：确保相对导入带有 .js 扩展名。');

    // Long title gets clipped within 60 chars
    const longL1 = buildDowngradeL1RuleFromSkill({
      ...skill,
      title: '这是一个非常非常非常非常非常非常非常非常非常非常非常非常长的项目验证与构建发布工作流 (5 步)',
    });
    expect(longL1.title.length).toBeLessThanOrEqual(60);
    expect(longL1.title).toContain('（由技能退化保留）');
  });
});
