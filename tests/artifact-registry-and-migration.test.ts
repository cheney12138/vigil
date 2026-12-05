import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FsArtifactRegistry } from '../src/adapters/managed-artifacts/fs-artifact-registry.js';
import { readManifest, upsertManifestEntry } from '../src/adapters/managed-artifacts/manifest-store.js';
import {
  computeVigilProjectSlug,
  vigilHandbookDir,
  vigilHandbookSkillPath,
  vigilManifestPath,
  vigilProjectsDir,
} from '../src/adapters/managed-artifacts/paths.js';
import {
  buildClaudeStandaloneEfficiencyFile,
  buildVigilManagedFenceBlock,
} from '../src/domain/harness-playbooks.js';
import type {
  HandbookRuleInput,
  HandbookSkillLinkStatus,
  HandbookStorePort,
  StoredHandbookRule,
} from '../src/ports/managed-artifacts.js';

const tempDirs: string[] = [];

async function makeTempHome(prefix = 'vigil-registry-'): Promise<string> {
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

/**
 * Disk-backed mock `HandbookStorePort` scoped strictly inside a temporary `homeDir`,
 * avoiding any dependency on `fs-handbook-store.ts`.
 */
function createMockHandbookStore(homeDir: string): {
  readonly store: HandbookStorePort;
  readonly rules: Map<string, StoredHandbookRule>;
  readonly getRebuildCalls: () => number;
  readonly getSyncCalls: () => number;
} {
  const handbookDir = vigilHandbookDir({ homeDir });
  const skillPath = vigilHandbookSkillPath({ homeDir });
  const rules = new Map<string, StoredHandbookRule>();
  let rebuildCalls = 0;
  let syncCalls = 0;

  const hostSkillLinks = (): ReadonlyArray<{ readonly hostId: string; readonly linkPath: string }> => [
    { hostId: 'claude-code', linkPath: path.join(homeDir, '.claude', 'skills', 'vigil-handbook') },
    { hostId: 'codex', linkPath: path.join(homeDir, '.codex', 'skills', 'vigil-handbook') },
  ];

  const writeSkillMd = async (): Promise<void> => {
    await mkdir(handbookDir, { recursive: true });
    const lines = [
      '---',
      'name: vigil-handbook',
      'description: Vigil 托管开发手册与项目规范索引（按需加载）',
      '---',
      '',
      '# Vigil 开发手册',
      '',
      ...Array.from(rules.values()).map((r) => `- **${r.title}** (${r.scope})`),
      '',
    ];
    await writeFile(skillPath, lines.join('\n'), 'utf8');
  };

  const store: HandbookStorePort = {
    async upsertRule(input: HandbookRuleInput): Promise<StoredHandbookRule> {
      const ruleFile =
        input.scope === 'project' && input.projectCwd !== undefined
          ? path.join(handbookDir, 'projects', `${computeVigilProjectSlug(input.projectCwd)}.md`)
          : path.join(handbookDir, 'rules', `${input.topic}.md`);
      await mkdir(path.dirname(ruleFile), { recursive: true });
      const rawBlock = `<!-- vigil-rule: ${input.id} -->\n- **${input.title}**：${input.body}\n`;
      await writeFile(ruleFile, rawBlock, 'utf8');
      const stored: StoredHandbookRule = {
        ...input,
        filePath: ruleFile,
        displayPath: ruleFile,
        createdAt: input.createdAt ?? Date.now(),
        rawBlock,
      };
      rules.set(input.id, stored);
      return stored;
    },

    async removeRule(ruleId: string): Promise<{ readonly removed: boolean; readonly filePath?: string }> {
      const existing = rules.get(ruleId);
      if (existing === undefined) {
        return { removed: false };
      }
      rules.delete(ruleId);
      return { removed: true, filePath: existing.filePath };
    },

    async listRules(): Promise<readonly StoredHandbookRule[]> {
      return Array.from(rules.values());
    },

    async rebuildSkillIndex(): Promise<{ readonly skillPath: string; readonly ruleCount: number }> {
      rebuildCalls += 1;
      await writeSkillMd();
      return { skillPath, ruleCount: rules.size };
    },

    async syncSkillSymlinks(): Promise<readonly HandbookSkillLinkStatus[]> {
      syncCalls += 1;
      await writeSkillMd();
      const statuses: HandbookSkillLinkStatus[] = [];
      for (const item of hostSkillLinks()) {
        await mkdir(path.dirname(item.linkPath), { recursive: true });
        try {
          await lstat(item.linkPath);
        } catch {
          await symlink(handbookDir, item.linkPath);
        }
        statuses.push({
          hostId: item.hostId,
          linkPath: item.linkPath,
          displayPath: item.linkPath,
          targetDir: handbookDir,
          linked: true,
        });
      }
      return statuses;
    },

    async removeAllSkillSymlinks(): Promise<readonly string[]> {
      const removed: string[] = [];
      for (const item of hostSkillLinks()) {
        try {
          const info = await lstat(item.linkPath);
          if (info.isSymbolicLink()) {
            await rm(item.linkPath, { force: true });
            removed.push(item.linkPath);
          }
        } catch {
          // ignore ENOENT
        }
      }
      return removed;
    },

    async inspectSkillSymlinks(): Promise<readonly HandbookSkillLinkStatus[]> {
      const statuses: HandbookSkillLinkStatus[] = [];
      for (const item of hostSkillLinks()) {
        let linked = false;
        try {
          const info = await lstat(item.linkPath);
          linked = info.isSymbolicLink();
        } catch {
          linked = false;
        }
        statuses.push({
          hostId: item.hostId,
          linkPath: item.linkPath,
          displayPath: item.linkPath,
          targetDir: handbookDir,
          linked,
        });
      }
      return statuses;
    },

    buildProjectHintSync(cwd: string): string | undefined {
      return rules.size > 0 ? `handbook:${cwd}` : undefined;
    },
  };

  return {
    store,
    rules,
    getRebuildCalls: () => rebuildCalls,
    getSyncCalls: () => syncCalls,
  };
}

describe('FsArtifactRegistry & ManifestStore', () => {
  it('1. inspectSnapshot scans all 7 artifact categories accurately and prunes ghost manifest entries', async () => {
    const home = await makeTempHome();
    const projectDir = path.join(home, 'workspace', 'demo-app');
    await mkdir(projectDir, { recursive: true });

    const { store } = createMockHandbookStore(home);

    // 1) Hooks: Antigravity + Claude Code + Codex + Codex vigil.rules + Pi beacon
    await mkdir(path.join(home, '.gemini', 'config'), { recursive: true });
    await writeFile(
      path.join(home, '.gemini', 'config', 'hooks.json'),
      JSON.stringify({ 'agent-pulse': { PreToolUse: [{ hooks: [{ command: 'node cli.js hook agy' }] }] } }, null, 2),
      'utf8',
    );
    await mkdir(path.join(home, '.claude'), { recursive: true });
    await writeFile(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'node cli.js hook claude' }] }] } }, null, 2),
      'utf8',
    );
    await mkdir(path.join(home, '.codex', 'rules'), { recursive: true });
    await writeFile(
      path.join(home, '.codex', 'hooks.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'node cli.js hook codex' }] }] } }, null, 2),
      'utf8',
    );
    await writeFile(
      path.join(home, '.codex', 'rules', 'vigil.rules'),
      '# vigil-managed: codex-prefix-rule\nprefix_rule(pattern=["npm", "test"], decision="allow")\n',
      'utf8',
    );
    await mkdir(path.join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    await writeFile(
      path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts'),
      'export default function beacon() {}\n',
      'utf8',
    );

    // 2) LaunchAgent
    await mkdir(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(
      path.join(home, 'Library', 'LaunchAgents', 'com.agentpulse.daemon.plist'),
      '<plist><dict><key>Label</key><string>com.agentpulse.daemon</string></dict></plist>\n',
      'utf8',
    );

    // 3) Efficiency Fences: v2 Claude @import (active) + legacy Codex vigil-harness-pack (legacy)
    const claudeStandalonePath = path.join(home, '.vigil', 'agents', 'claude-code.md');
    await mkdir(path.dirname(claudeStandalonePath), { recursive: true });
    await writeFile(
      claudeStandalonePath,
      buildClaudeStandaloneEfficiencyFile(['checklist-anchoring', 'small-task-fast-path']),
      'utf8',
    );
    await writeFile(
      path.join(home, '.claude', 'CLAUDE.md'),
      `${buildVigilManagedFenceBlock({
        sourceId: 'claude-code',
        enabledPlaybooks: ['checklist-anchoring', 'small-task-fast-path'],
        importPath: claudeStandalonePath,
      })}\n`,
      'utf8',
    );
    await writeFile(
      path.join(home, '.codex', 'AGENTS.md'),
      [
        '# User Global Rules',
        '',
        '<!-- vigil-harness-pack:start playbooks=checklist-anchoring -->',
        '## Old Pack',
        '<!-- vigil-harness-pack:end -->',
        '',
      ].join('\n'),
      'utf8',
    );

    // 4) Handbook rules + Skill symlinks
    await store.upsertRule({
      id: 'rule-boundary-1',
      title: '领域层零 I/O',
      body: 'src/domain 禁止 import node:fs',
      scope: 'project',
      topic: 'boundary',
      origin: '资产工作台',
      projectName: 'demo-app',
      projectCwd: projectDir,
    });
    await store.syncSkillSymlinks();

    // 5) Private project policy guard + global policy guard
    const slug = computeVigilProjectSlug(projectDir);
    const projectPolicyDir = path.join(vigilProjectsDir({ homeDir: home }), slug);
    await mkdir(projectPolicyDir, { recursive: true });
    await writeFile(
      path.join(projectPolicyDir, 'meta.json'),
      JSON.stringify({ projectName: 'demo-app', repoRoot: projectDir }),
      'utf8',
    );
    await writeFile(
      path.join(projectPolicyDir, 'rules.json'),
      JSON.stringify({ commandGuards: [{ id: 'no-force-push', pattern: 'git push --force' }] }),
      'utf8',
    );

    // 6) Legacy `## SmartFlow 沉淀规范` in project AGENTS.md
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      [
        '# Demo App',
        '',
        '## SmartFlow 沉淀规范',
        '',
        '<!-- smartflow-asset: legacy-tip-1 -->',
        '- **先跑单测**：改完 domain 后先跑 vitest',
        '',
      ].join('\n'),
      'utf8',
    );

    // 7) Stale ghost entry in manifest.json that no longer exists on disk
    const manifestPath = vigilManifestPath({ homeDir: home });
    await upsertManifestEntry(manifestPath, {
      id: 'hook:dsh',
      category: 'hook',
      targetPath: path.join(home, '.dsh', 'hooks.json'),
      origin: '数据源接入',
      recordedAt: Date.now() - 10_000,
    });
    await upsertManifestEntry(manifestPath, {
      id: 'hook:codex',
      category: 'hook',
      targetPath: path.join(home, '.codex', 'hooks.json'),
      origin: '数据源接入',
      preExisted: true,
      preExistingState: { featuresHooksWasEnabled: false },
      recordedAt: Date.now(),
    });

    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore: store,
      knownProjectDirs: () => [projectDir],
    });

    const snapshot = await registry.inspectSnapshot();
    const ids = new Set(snapshot.items.map((item) => item.id));

    expect(ids.has('hook:antigravity')).toBe(true);
    expect(ids.has('hook:claude-code')).toBe(true);
    expect(ids.has('hook:codex')).toBe(true);
    expect(ids.has('hook:codex-rules')).toBe(true);
    expect(ids.has('hook:pi-beacon')).toBe(true);
    expect(ids.has('hook:dsh')).toBe(false);
    expect(ids.has('launch-agent:daemon')).toBe(true);
    expect(ids.has('fence:claude-code')).toBe(true);
    expect(ids.has('fence:codex')).toBe(true);
    expect(ids.has('skill-link:claude-code')).toBe(true);
    expect(ids.has('skill-link:codex')).toBe(true);
    expect(ids.has('handbook-rule:rule-boundary-1')).toBe(true);
    expect(ids.has(`policy:project:${slug}`)).toBe(true);

    const legacyItem = snapshot.items.find((i) => i.category === 'legacy_rule');
    expect(legacyItem).toBeDefined();
    expect(legacyItem?.status).toBe('legacy');
    expect(legacyItem?.projectName).toBe('demo-app');

    const claudeFence = snapshot.items.find((i) => i.id === 'fence:claude-code');
    expect(claudeFence?.status).toBe('active');
    expect(claudeFence?.preview).toContain('Vigil 效率约定');
    expect(claudeFence?.estimatedTokens).toBeGreaterThan(20);

    const codexFence = snapshot.items.find((i) => i.id === 'fence:codex');
    expect(codexFence?.status).toBe('legacy');

    const skillLink = snapshot.items.find((i) => i.id === 'skill-link:claude-code');
    expect(skillLink?.preview).toContain('vigil-handbook');
    expect(skillLink?.estimatedTokens).toBeGreaterThan(0);

    expect(snapshot.summary.hookCount).toBe(5);
    expect(snapshot.summary.fenceCount).toBe(2);
    expect(snapshot.summary.handbookRuleCount).toBe(1);
    expect(snapshot.summary.policyGuardCount).toBe(1);
    expect(snapshot.summary.legacyCount).toBe(2); // codex legacy fence + project legacy rule
    expect(snapshot.summary.totalEstimatedTokens).toBe(
      (claudeFence?.estimatedTokens ?? 0) +
        (codexFence?.estimatedTokens ?? 0) +
        (skillLink?.estimatedTokens ?? 0) * 2,
    );

    // Ghost manifest entry `hook:dsh` must have been pruned automatically
    const reconciled = await readManifest(manifestPath);
    expect(reconciled.entries['hook:dsh']).toBeUndefined();
    expect(reconciled.entries['hook:codex']).toBeDefined();
  });

  it('2. uninstallById removes targeted items cleanly with zero side effects on user content', async () => {
    const home = await makeTempHome();
    const { store } = createMockHandbookStore(home);

    const codexAgentsPath = path.join(home, '.codex', 'AGENTS.md');
    await mkdir(path.dirname(codexAgentsPath), { recursive: true });
    await writeFile(
      codexAgentsPath,
      [
        '# My Custom Rules',
        'Keep TypeScript strict.',
        '',
        buildVigilManagedFenceBlock({
          sourceId: 'codex',
          enabledPlaybooks: ['checklist-anchoring'],
        }),
        '',
      ].join('\n'),
      'utf8',
    );

    const codexHooksPath = path.join(home, '.codex', 'hooks.json');
    await writeFile(
      codexHooksPath,
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'node cli.js hook codex' }] }] } }),
      'utf8',
    );
    await upsertManifestEntry(vigilManifestPath({ homeDir: home }), {
      id: 'hook:codex',
      category: 'hook',
      targetPath: codexHooksPath,
      origin: '数据源接入',
      preExisted: true,
      preExistingState: { featuresHooksWasEnabled: false },
      recordedAt: Date.now(),
    });

    const hookCalls: Array<{ sourceId: string; rollback?: boolean }> = [];
    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore: store,
      uninstallHook: async (sourceId, opts) => {
        hookCalls.push({ sourceId, rollback: opts?.rollbackFeaturesHooks });
        await rm(codexHooksPath, { force: true });
        return { ok: true, message: 'removed' };
      },
    });

    const fenceRes = await registry.uninstallById('fence:codex');
    expect(fenceRes.ok).toBe(true);
    expect(fenceRes.removedIds).toEqual(['fence:codex']);
    expect(fenceRes.backupDir).toBeDefined();
    expect(await readFile(codexAgentsPath, 'utf8')).toBe('# My Custom Rules\nKeep TypeScript strict.\n');

    const hookRes = await registry.uninstallById('hook:codex');
    expect(hookRes.ok).toBe(true);
    expect(hookCalls).toEqual([{ sourceId: 'codex', rollback: true }]);
    expect(existsSync(codexHooksPath)).toBe(false);
  });

  it('3. uninstallAll("external_only") clears all external injections with backups while preserving ~/.vigil/handbook and local data', async () => {
    const home = await makeTempHome();
    const { store } = createMockHandbookStore(home);

    // External artifacts: Antigravity hook, Pi beacon, LaunchAgent, Claude fence + @import, Skill symlinks, Global legacy rule
    await mkdir(path.join(home, '.gemini', 'config'), { recursive: true });
    const agyHooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
    await writeFile(
      agyHooksPath,
      JSON.stringify({
        otherPlugin: { enabled: true },
        'agent-pulse': { PreToolUse: [{ hooks: [{ command: 'node cli.js hook agy' }] }] },
      }),
      'utf8',
    );

    await mkdir(path.join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    const piBeaconPath = path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts');
    await writeFile(piBeaconPath, 'export default {};\n', 'utf8');

    await mkdir(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    const plistPath = path.join(home, 'Library', 'LaunchAgents', 'com.agentpulse.daemon.plist');
    await writeFile(plistPath, '<plist/>\n', 'utf8');

    await mkdir(path.join(home, '.claude'), { recursive: true });
    const claudeMdPath = path.join(home, '.claude', 'CLAUDE.md');
    const standalonePath = path.join(home, '.vigil', 'agents', 'claude-code.md');
    await mkdir(path.dirname(standalonePath), { recursive: true });
    await writeFile(standalonePath, buildClaudeStandaloneEfficiencyFile(['small-task-fast-path']), 'utf8');
    await writeFile(
      claudeMdPath,
      [
        '# User Claude Instructions',
        '',
        buildVigilManagedFenceBlock({
          sourceId: 'claude-code',
          enabledPlaybooks: ['small-task-fast-path'],
          importPath: standalonePath,
        }),
        '',
        '## SmartFlow 沉淀规范',
        '',
        '<!-- smartflow-asset: g-1 -->',
        '- **全局规范**：保持简洁',
        '',
      ].join('\n'),
      'utf8',
    );

    await store.upsertRule({
      id: 'kept-rule',
      title: '保留的手册规则',
      body: '卸载 external_only 时应保留',
      scope: 'global',
      topic: 'workflow',
      origin: '开发手册',
    });
    await store.syncSkillSymlinks();

    // Local data that MUST be preserved
    await mkdir(path.join(home, '.agentpulse'), { recursive: true });
    const globalPolicyPath = path.join(home, '.agentpulse', 'rules.json');
    await writeFile(globalPolicyPath, JSON.stringify({ commandGuards: [] }), 'utf8');
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    const traceDbPath = path.join(home, '.smartflow', 'trace.db');
    await writeFile(traceDbPath, 'sqlite-data', 'utf8');

    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore: store,
    });

    const result = await registry.uninstallAll('external_only');
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('external_only');
    expect(result.backupDir).toBeDefined();
    expect(existsSync(result.backupDir!)).toBe(true);

    // External injections are gone, user content preserved
    const agyAfter = JSON.parse(await readFile(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect(agyAfter['agent-pulse']).toBeUndefined();
    expect(agyAfter['otherPlugin']).toEqual({ enabled: true });

    expect(existsSync(piBeaconPath)).toBe(false);
    expect(existsSync(plistPath)).toBe(false);
    expect(existsSync(standalonePath)).toBe(false);
    expect(await readFile(claudeMdPath, 'utf8')).toBe('# User Claude Instructions\n');

    const symlinksAfter = await store.inspectSkillSymlinks();
    expect(symlinksAfter.every((s) => !s.linked)).toBe(true);

    // Local handbook, policy, and trace.db MUST be preserved
    expect(existsSync(vigilHandbookSkillPath({ homeDir: home }))).toBe(true);
    expect(await store.listRules()).toHaveLength(1);
    expect(existsSync(globalPolicyPath)).toBe(true);
    expect(existsSync(traceDbPath)).toBe(true);
  });

  it('4. uninstallAll("purge_local_data") removes both external injections and local Vigil/AgentPulse/SmartFlow data', async () => {
    const home = await makeTempHome();
    const { store } = createMockHandbookStore(home);

    await mkdir(path.join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    const piBeaconPath = path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts');
    await writeFile(piBeaconPath, 'export default {};\n', 'utf8');

    await store.upsertRule({
      id: 'purge-me',
      title: '待清理规则',
      body: 'purge 后应消失',
      scope: 'global',
      topic: 'trap',
      origin: '开发手册',
    });
    await store.syncSkillSymlinks();

    await mkdir(path.join(home, '.agentpulse'), { recursive: true });
    await writeFile(path.join(home, '.agentpulse', 'rules.json'), '{"rules":[1]}', 'utf8');
    await writeFile(path.join(home, '.agentpulse', 'runtime-sessions.json'), '{}', 'utf8');
    await writeFile(path.join(home, '.agentpulse', 'l2-cache.json'), '{}', 'utf8');
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await writeFile(path.join(home, '.smartflow', 'trace.db'), 'sqlite', 'utf8');

    const projectDir = path.join(home, 'repo-outside');
    await mkdir(projectDir, { recursive: true });
    const projectUserFile = path.join(projectDir, 'README.md');
    await writeFile(projectUserFile, '# Keep repo safe\n', 'utf8');

    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore: store,
    });

    const result = await registry.uninstallAll('purge_local_data');
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('purge_local_data');

    expect(existsSync(piBeaconPath)).toBe(false);
    expect(existsSync(vigilHandbookDir({ homeDir: home }))).toBe(false);
    expect(existsSync(vigilProjectsDir({ homeDir: home }))).toBe(false);
    expect(existsSync(vigilManifestPath({ homeDir: home }))).toBe(false);
    expect(existsSync(path.join(home, '.agentpulse', 'rules.json'))).toBe(false);
    expect(existsSync(path.join(home, '.agentpulse', 'runtime-sessions.json'))).toBe(false);
    expect(existsSync(path.join(home, '.agentpulse', 'l2-cache.json'))).toBe(false);
    expect(existsSync(path.join(home, '.smartflow', 'trace.db'))).toBe(false);

    // User's repo files are untouched
    expect(existsSync(projectUserFile)).toBe(true);
  });

  it('5. migrateLegacyArtifacts() upgrades legacy fences, migrates SmartFlow entries to handbook, cleans empty sections, and 100% preserves user handwritten rules', async () => {
    const home = await makeTempHome();
    const projectMixedDir = path.join(home, 'workspace', 'mixed-repo');
    const projectOnlyLegacyDir = path.join(home, 'workspace', 'clean-repo');
    await mkdir(projectMixedDir, { recursive: true });
    await mkdir(projectOnlyLegacyDir, { recursive: true });

    const { store, rules, getRebuildCalls, getSyncCalls } = createMockHandbookStore(home);

    // Legacy fence in ~/.codex/AGENTS.md with custom subset of playbooks
    const codexAgentsPath = path.join(home, '.codex', 'AGENTS.md');
    await mkdir(path.dirname(codexAgentsPath), { recursive: true });
    await writeFile(
      codexAgentsPath,
      [
        '# Codex Global',
        '',
        '<!-- vigil-harness-pack:start playbooks=checklist-anchoring,targeted-verify-first -->',
        '## Old Harness Pack',
        '- old rule text',
        '<!-- vigil-harness-pack:end -->',
        '',
      ].join('\n'),
      'utf8',
    );

    // Project 1: Mixed handwritten rule + legacy SmartFlow entries under `## SmartFlow 沉淀规范`
    const mixedAgentsPath = path.join(projectMixedDir, 'AGENTS.md');
    await writeFile(
      mixedAgentsPath,
      [
        '# Mixed Repo',
        '',
        '## SmartFlow 沉淀规范',
        '',
        '- 手写规则 A：严禁删除这行手工规范',
        '',
        '<!-- smartflow-asset: sf-boundary-1 -->',
        '- **架构红线**：领域层严禁引用 Node I/O',
        '',
        '- **避坑指南**：修改协议后同步更新 Swift 模型 <!-- smartflow-asset: sf-trap-2 -->',
        '',
        '- 手写规则 B：也必须原样保留',
        '',
      ].join('\n'),
      'utf8',
    );

    // Project 2: ONLY legacy SmartFlow entries (section & file become empty -> file cleaned up)
    const onlyLegacyAgentsPath = path.join(projectOnlyLegacyDir, 'AGENTS.md');
    await writeFile(
      onlyLegacyAgentsPath,
      [
        '## SmartFlow 沉淀规范',
        '',
        '<!-- smartflow-asset: sf-only-1 -->',
        '- **唯一沉淀**：迁移后此空章节和空文件应被清理',
        '',
      ].join('\n'),
      'utf8',
    );

    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore: store,
      knownProjectDirs: () => [projectMixedDir, projectOnlyLegacyDir],
    });

    const migration = await registry.migrateLegacyArtifacts();
    expect(migration.ok).toBe(true);
    expect(migration.migratedFenceCount).toBe(1);
    expect(migration.migratedRuleCount).toBe(3);
    expect(migration.cleanedFiles).toEqual(
      expect.arrayContaining([codexAgentsPath, mixedAgentsPath, onlyLegacyAgentsPath]),
    );
    expect(migration.backupDir).toBeDefined();
    expect(existsSync(migration.backupDir!)).toBe(true);

    // Codex fence upgraded to v2 preserving the exact 2 playbooks
    const upgradedCodex = await readFile(codexAgentsPath, 'utf8');
    expect(upgradedCodex).toContain('<!-- vigil-managed:start v=2 playbooks=checklist-anchoring,targeted-verify-first -->');
    expect(upgradedCodex).not.toContain('vigil-harness-pack');
    expect(upgradedCodex).toContain('# Codex Global');

    // Mixed project AGENTS.md keeps BOTH handwritten rules under `## SmartFlow 沉淀规范`, removes only markers
    const mixedAfter = await readFile(mixedAgentsPath, 'utf8');
    expect(mixedAfter).toContain('## SmartFlow 沉淀规范');
    expect(mixedAfter).toContain('- 手写规则 A：严禁删除这行手工规范');
    expect(mixedAfter).toContain('- 手写规则 B：也必须原样保留');
    expect(mixedAfter).not.toContain('smartflow-asset:');
    expect(mixedAfter).not.toContain('sf-boundary-1');
    expect(mixedAfter).not.toContain('sf-trap-2');

    // Empty-only project AGENTS.md is cleaned up completely
    expect(existsSync(onlyLegacyAgentsPath)).toBe(false);

    // All 3 rules landed in handbookStore with origin '历史沉淀迁回' and rebuilt skill index/symlinks
    expect(rules.size).toBe(3);
    expect(rules.get('sf-boundary-1')).toMatchObject({
      scope: 'project',
      topic: 'boundary',
      origin: '历史沉淀迁回',
      projectName: 'mixed-repo',
      projectCwd: projectMixedDir,
    });
    expect(rules.get('sf-trap-2')).toMatchObject({
      scope: 'project',
      topic: 'trap',
      origin: '历史沉淀迁回',
    });
    expect(rules.get('sf-only-1')).toMatchObject({
      scope: 'project',
      origin: '历史沉淀迁回',
      projectName: 'clean-repo',
    });
    expect(getRebuildCalls()).toBeGreaterThanOrEqual(1);
    expect(getSyncCalls()).toBeGreaterThanOrEqual(1);

    // Re-scanning after migration shows 0 legacy items
    const snapshotAfter = await registry.inspectSnapshot();
    expect(snapshotAfter.summary.legacyCount).toBe(0);
  });
});
