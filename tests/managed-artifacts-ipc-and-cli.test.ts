import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import {
  vigilHandbookDir,
  vigilHandbookSkillPath,
  vigilManifestPath,
} from '../src/adapters/managed-artifacts/paths.js';
import { main as runCliMain } from '../src/app/cli.js';
import { SourceRegistry } from '../src/app/daemon/source-registry.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  ArtifactUninstallResult,
  LegacyMigrationResult,
  ManagedArtifactCategory,
  ManagedArtifactsSnapshot,
} from '../src/domain/types.js';
import type { IpcServerMessage, LiveFactsBatch, LiveIngestionPort } from '../src/ports/index.js';

const TEMP_DIRS: string[] = [];
const CLEANUPS: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUPS.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function makeTempDir(prefix = 'vigil-managed-ipc-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

class NoopIngestion implements LiveIngestionPort {
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {}

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

describe('ManagedArtifacts IPC, SourceRegistry, LiveDaemon & CLI', () => {
  it('UnixSocketServer 解析并路由 managed_artifacts_* 消息且下发 snapshot.managedArtifacts', async () => {
    const tmp = await makeTempDir('vigil-ipc-artifacts-');
    const socketPath = path.join(tmp, 'daemon.sock');

    const fakeSnapshot: ManagedArtifactsSnapshot = {
      scannedAt: 1_736_000_000_000,
      vigilRoot: path.join(tmp, '.vigil'),
      handbookDir: path.join(tmp, '.vigil', 'handbook'),
      items: [
        {
          id: 'hook:codex',
          category: 'hook',
          scope: 'global',
          sourceId: 'codex',
          title: 'Codex Hook',
          description: 'Hooks',
          origin: 'source_control:install_hook',
          targetPath: path.join(tmp, '.codex', 'hooks.json'),
          displayPath: '~/.codex/hooks.json',
          status: 'active',
          removable: true,
        },
      ],
      summary: {
        activeCount: 1,
        legacyCount: 0,
        hookCount: 1,
        fenceCount: 0,
        handbookRuleCount: 0,
        policyGuardCount: 0,
        totalEstimatedTokens: 0,
      },
    };

    const onRefresh = vi.fn(async () => undefined);
    const onUninstall = vi.fn(
      async (req: {
        readonly artifactId?: string;
        readonly category?: ManagedArtifactCategory;
        readonly mode?: 'external_only' | 'purge_local_data';
      }): Promise<ArtifactUninstallResult> => ({
        ok: true,
        ...(req.mode === undefined ? {} : { mode: req.mode }),
        removedIds: req.artifactId ? [req.artifactId] : ['hook:codex'],
        skippedIds: [],
        message: `uninstalled:${req.artifactId ?? req.category ?? req.mode ?? 'external_only'}`,
      }),
    );
    const onMigrate = vi.fn(
      async (): Promise<LegacyMigrationResult> => ({
        ok: true,
        migratedFenceCount: 1,
        migratedRuleCount: 2,
        cleanedFiles: ['/tmp/AGENTS.md'],
        message: 'migrated 2 rules and 1 fence',
      }),
    );

    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      getManagedArtifacts: () => fakeSnapshot,
      onBeacon: () => undefined,
      onManagedArtifactsRefresh: onRefresh,
      onManagedArtifactsUninstall: onUninstall,
      onManagedArtifactsMigrate: onMigrate,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    const snapMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'snapshot with managedArtifacts',
    );
    expect(snapMsg.managedArtifacts?.summary.activeCount).toBe(1);
    expect(snapMsg.managedArtifacts?.items[0]?.id).toBe('hook:codex');

    // 1. refresh
    client.send({ type: 'managed_artifacts_refresh' });
    const refreshAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'managed_artifacts_refresh',
        ),
      'refresh ack',
    );
    expect(refreshAck.ok).toBe(true);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 2. migrate
    client.send({ type: 'managed_artifacts_migrate' });
    const migrateAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'managed_artifacts_migrate',
        ),
      'migrate ack',
    );
    expect(migrateAck.ok).toBe(true);
    expect(migrateAck.detail).toBe('migrated 2 rules and 1 fence');
    expect(onMigrate).toHaveBeenCalledTimes(1);

    // 3. uninstall (valid)
    client.send({
      type: 'managed_artifacts_uninstall',
      artifactId: 'hook:codex',
      mode: 'external_only',
    });
    const uninstallAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'managed_artifacts_uninstall',
        ),
      'uninstall ack',
    );
    expect(uninstallAck.ok).toBe(true);
    expect(uninstallAck.detail).toBe('uninstalled:hook:codex');
    expect(onUninstall).toHaveBeenCalledWith({
      artifactId: 'hook:codex',
      mode: 'external_only',
    });

    // 4. invalid category & mode should produce error messages
    client.send({
      type: 'managed_artifacts_uninstall',
      category: 'not_a_category' as ManagedArtifactCategory,
    });
    await waitFor(
      () =>
        received.find(
          (m) => m.type === 'error' && m.message.includes('category'),
        ),
      'invalid category error',
    );

    client.send({
      type: 'managed_artifacts_uninstall',
      mode: 'invalid_mode' as 'external_only',
    });
    await waitFor(
      () =>
        received.find(
          (m) => m.type === 'error' && m.message.includes('mode'),
        ),
      'invalid mode error',
    );
  });

  it('SourceRegistry 支持 dsh 策略围栏，并在安装 Codex Hook 前记录 config.toml 原始状态与触发变更回调', async () => {
    const home = await makeTempDir('vigil-source-dsh-codex-');
    const codexRoot = path.join(home, '.codex');
    const dshRoot = path.join(home, '.dsh');
    await mkdir(codexRoot, { recursive: true });
    await mkdir(dshRoot, { recursive: true });
    await writeFile(path.join(codexRoot, 'config.toml'), 'model = "gpt-5"\n', 'utf8');

    const recordedEntries: Array<{
      id: string;
      category: string;
      preExisted?: boolean;
      preExistingState?: Record<string, unknown>;
    }> = [];
    let mutatedCount = 0;

    const registry = new SourceRegistry({
      tailers: {},
      homeDir: home,
      stateDir: path.join(home, '.agentpulse'),
      codexRoot,
      dshRoot,
      cliDistPath: '/opt/vigil/cli.js',
      onRecordExternalArtifact: (entry) => {
        recordedEntries.push(entry);
      },
      onExternalArtifactMutated: () => {
        mutatedCount += 1;
      },
    });

    // dsh 状态包含完整 harnessPack 元信息
    const dshBefore = registry.getStatuses().find((s) => s.id === 'dsh');
    expect(dshBefore?.harnessPackSupported).toBe(true);
    expect(dshBefore?.harnessPackInstalled).toBe(false);
    expect(dshBefore?.harnessPackPath).toBe('~/.dsh/AGENTS.md');

    // antigravity 状态包含完整 harnessPack 元信息
    const agyBefore = registry.getStatuses().find((s) => s.id === 'antigravity');
    expect(agyBefore?.harnessPackSupported).toBe(true);
    expect(agyBefore?.harnessPackInstalled).toBe(false);
    expect(agyBefore?.harnessPackPath).toBe('~/.gemini/config/AGENTS.md');

    const agyAgentsPath = path.join(home, '.gemini', 'config', 'AGENTS.md');
    const agyUserPrelude = '# AGY Custom Rules\n\n- Keep diffs clean.\n';
    await mkdir(path.dirname(agyAgentsPath), { recursive: true });
    await writeFile(agyAgentsPath, agyUserPrelude, 'utf8');

    const agyInstallRes = await registry.applyControl({
      sourceId: 'antigravity',
      op: 'set_harness_playbook',
      playbookId: 'checklist-anchoring',
      enabled: true,
    });
    expect(agyInstallRes.ok).toBe(true);
    expect(registry.getStatuses().find((s) => s.id === 'antigravity')?.harnessPackInstalled).toBe(
      true,
    );
    expect(registry.getInstalledHarnessPlaybooks('antigravity')).toEqual(['checklist-anchoring']);
    expect(await readFile(agyAgentsPath, 'utf8')).toContain('`update_steps`');
    expect(mutatedCount).toBe(1);

    const dshInstallRes = await registry.applyControl({
      sourceId: 'dsh',
      op: 'set_harness_playbook',
      playbookId: 'checklist-anchoring',
      enabled: true,
    });
    expect(dshInstallRes.ok).toBe(true);
    expect(existsSync(path.join(dshRoot, 'AGENTS.md'))).toBe(true);
    expect(registry.getStatuses().find((s) => s.id === 'dsh')?.harnessPackInstalled).toBe(true);
    expect(registry.getInstalledHarnessPlaybooks('dsh')).toEqual(['checklist-anchoring']);
    expect(mutatedCount).toBe(2);

    // 安装 Codex Hook 前 config.toml 未启用 [features] hooks = true
    const codexInstallRes = await registry.applyControl({
      sourceId: 'codex',
      op: 'install_hook',
    });
    expect(codexInstallRes.ok).toBe(true);
    expect(mutatedCount).toBe(3);
    expect(recordedEntries).toHaveLength(1);
    expect(recordedEntries[0]?.id).toBe('hook:codex');
    expect(recordedEntries[0]?.preExistingState).toEqual({
      featuresHooksWasEnabled: false,
    });
  });

  it('LiveDaemon + UnixSocketServer + FsHandbookStore + FsArtifactRegistry 端到端扫描 -> 迁移 -> 无痕卸载', async () => {
    const home = await makeTempDir('vigil-daemon-artifacts-');
    const projectDir = path.join(home, 'demo-repo');
    const claudeRoot = path.join(home, '.claude');
    const codexRoot = path.join(home, '.codex');
    const launchAgentsDir = path.join(home, 'Library', 'LaunchAgents');
    await mkdir(projectDir, { recursive: true });
    await mkdir(claudeRoot, { recursive: true });
    await mkdir(codexRoot, { recursive: true });
    await mkdir(launchAgentsDir, { recursive: true });

    // 1. 种子数据：Antigravity v2 围栏 + 旧版 Claude 围栏 + 项目仓库中历史 ## SmartFlow 沉淀规范 + 沙盒 LaunchAgent plist
    await mkdir(path.join(home, '.gemini', 'config'), { recursive: true });
    await writeFile(
      path.join(home, '.gemini', 'config', 'AGENTS.md'),
      [
        '# Antigravity Rules',
        '',
        '<!-- vigil-managed:start v=2 playbooks=checklist-anchoring -->',
        '## Vigil 效率约定',
        '- **阶段清单**：测试',
        '<!-- vigil-managed:end -->',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(claudeRoot, 'CLAUDE.md'),
      [
        '# User Rules',
        '',
        '<!-- vigil-harness-pack:start -->',
        '<!-- vigil-harness-pack: checklist-anchoring -->',
        '- 旧版清单规范',
        '<!-- vigil-harness-pack:end -->',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      [
        '# Repo Guide',
        '',
        '## SmartFlow 沉淀规范',
        '<!-- smartflow-asset: sf_cluster_legacy_1 -->',
        '- **ESM 扩展名**：相对导入必须带 .js 后缀',
        '',
      ].join('\n'),
      'utf8',
    );
    const plistPath = path.join(launchAgentsDir, 'com.agentpulse.daemon.plist');
    await writeFile(plistPath, '<plist version="1.0"><dict/></plist>\n', 'utf8');
    await writeFile(path.join(codexRoot, 'config.toml'), 'model = "gpt-5"\n', 'utf8');

    const socketPath = path.join(home, 'daemon.sock');
    const server = new UnixSocketServer({ socketPath });
    const ingestion = new NoopIngestion();
    let daemonRef: LiveDaemon | undefined;
    let syncedWorkshopCalls = 0;

    const sourceRegistry = new SourceRegistry({
      tailers: {},
      homeDir: home,
      stateDir: path.join(home, '.agentpulse'),
      claudeRoot,
      codexRoot,
      cliDistPath: '/opt/vigil/cli.js',
      onRecordExternalArtifact: (entry) => daemonRef?.recordExternalArtifact(entry),
      onExternalArtifactMutated: () => {
        if (daemonRef === undefined) return;
        return daemonRef.refreshManagedArtifacts().then(() => undefined);
      },
    });

    const daemon = new LiveDaemon({
      ingestion,
      ipc: server,
      diagnoser: {
        name: 'noop',
        diagnose: async (req) => ({
          id: 'noop',
          targetEpisodeId: req.episode.id,
          verdict: 'uncertain',
          confidence: 'low',
          citedFactIds: [],
          verificationStatus: 'degraded_offline',
          oneLineSummary: 'noop',
          createdAt: Date.now(),
        }),
      },
      createEngine: () => new SessionEngine(),
      homeDir: home,
      claudeRoot,
      codexRoot,
      enableCodexAppServer: false,
      codexAppServerBridge: null,
      runtimeStateStore: null,
      getAgentSources: () => sourceRegistry.getStatuses(daemon.getActiveCountsBySource()),
      onSourceControl: (control) => sourceRegistry.applyControl(control),
      getHarnessWorkshop: () => ({
        status: 'ready',
        days: 14,
        minSamples: 5,
        scannedSessions: 0,
        totalEpisodes: 0,
        mutatingEpisodes: 0,
        scaleCounts: { S: 0, M: 0, L: 0 },
        playbooks: [],
        matrix: [],
        insights: [],
      }),
      onSyncHarnessWorkshopFromDisk: () => {
        syncedWorkshopCalls += 1;
      },
    });
    daemonRef = daemon;
    CLEANUPS.push(() => daemon.stop());

    await daemon.start();

    // 注入一个归属 projectDir 的会话，使 knownProjectDirs() 能发现该仓库里的历史规则
    ingestion.emit({
      sessionId: 'sess-proj-1',
      agentType: 'pi',
      cwd: projectDir,
      sourcePath: path.join(home, '.pi', 'agent', 'sessions', 's1.jsonl'),
      events: [
        {
          id: 'f1',
          parentId: null,
          ts: Date.now(),
          kind: 'session_meta',
          sessionId: 'sess-proj-1',
          cwd: projectDir,
          agentType: 'pi',
        },
      ],
      warnings: [],
    });

    // 通过 SourceRegistry 安装 Codex Hook（记入 featuresHooksWasEnabled: false）
    const codexRes = await sourceRegistry.applyControl({
      sourceId: 'codex',
      op: 'install_hook',
    });
    expect(codexRes.ok).toBe(true);
    expect(await readFile(path.join(codexRoot, 'config.toml'), 'utf8')).toContain('hooks = true');

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    // 触发一次 refresh 确认扫描到全部 4 类条目
    client.send({ type: 'managed_artifacts_refresh' });
    const initialUpdate = await waitFor(
      () =>
        [...messages]
          .reverse()
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'managed_artifacts_update' }> =>
              m.type === 'managed_artifacts_update' &&
              m.snapshot.items.some((item) => item.category === 'legacy_rule'),
          ),
      'managed_artifacts_update with legacy_rule',
    );
    expect(initialUpdate.snapshot.items.some((i) => i.id === 'fence:antigravity' && i.status === 'active')).toBe(true);
    expect(initialUpdate.snapshot.items.some((i) => i.id === 'fence:claude-code' && i.status === 'legacy')).toBe(true);
    expect(initialUpdate.snapshot.items.some((i) => i.id === 'hook:codex')).toBe(true);
    expect(initialUpdate.snapshot.items.some((i) => i.id === 'launch-agent:daemon')).toBe(true);

    // 2. 发起迁移：迁回历史规则 + 升级旧围栏
    const countBeforeMigrate = messages.length;
    client.send({ type: 'managed_artifacts_migrate' });
    const migrateAck = await waitFor(
      () =>
        messages
          .slice(countBeforeMigrate)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'managed_artifacts_migrate',
          ),
      'migrate ack',
    );
    expect(migrateAck.ok).toBe(true);

    const afterMigrateUpdate = await waitFor(
      () =>
        messages
          .slice(countBeforeMigrate)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'managed_artifacts_update' }> =>
              m.type === 'managed_artifacts_update' && m.lastActionOk === true,
          ),
      'post-migrate update',
    );
    expect(afterMigrateUpdate.snapshot.summary.legacyCount).toBe(0);
    expect(afterMigrateUpdate.snapshot.summary.handbookRuleCount).toBe(1);
    expect(existsSync(vigilHandbookSkillPath({ homeDir: home }))).toBe(true);
    const repoAgentsAfterMigrate = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(repoAgentsAfterMigrate).toContain('# Repo Guide');
    expect(repoAgentsAfterMigrate).not.toContain('sf_cluster_legacy_1');
    const claudeMdAfterMigrate = await readFile(path.join(claudeRoot, 'CLAUDE.md'), 'utf8');
    expect(claudeMdAfterMigrate).toContain('<!-- vigil-managed:start');
    expect(claudeMdAfterMigrate).toContain('mode=import');
    expect(claudeMdAfterMigrate).toContain('<!-- vigil-managed:end -->');
    expect(claudeMdAfterMigrate).not.toContain('<!-- vigil-harness-pack:start -->');

    // 确认三页联动广播已触发
    expect(
      messages.slice(countBeforeMigrate).some((m) => m.type === 'agent_sources_update'),
    ).toBe(true);
    expect(
      messages.slice(countBeforeMigrate).some((m) => m.type === 'harness_workshop_update'),
    ).toBe(true);
    expect(syncedWorkshopCalls).toBeGreaterThanOrEqual(1);

    // 3. 发起 external_only 无痕卸载
    const countBeforeUninstall = messages.length;
    client.send({
      type: 'managed_artifacts_uninstall',
      mode: 'external_only',
    });
    const uninstallAck = await waitFor(
      () =>
        messages
          .slice(countBeforeUninstall)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'managed_artifacts_uninstall',
          ),
      'uninstall ack',
    );
    expect(uninstallAck.ok).toBe(true);

    // 外部注入全部撤回：Codex config.toml 回滚、Claude 围栏剥离、LaunchAgent plist 移除、Skill 软链接拆除
    const codexTomlAfter = await readFile(path.join(codexRoot, 'config.toml'), 'utf8');
    expect(codexTomlAfter).not.toContain('hooks = true');
    expect(codexTomlAfter).toContain('model = "gpt-5"');

    const claudeMdAfterUninstall = await readFile(path.join(claudeRoot, 'CLAUDE.md'), 'utf8');
    expect(claudeMdAfterUninstall).toContain('# User Rules');
    expect(claudeMdAfterUninstall).not.toContain('vigil-managed:start');

    const agyAgentsAfterUninstall = await readFile(
      path.join(home, '.gemini', 'config', 'AGENTS.md'),
      'utf8',
    );
    expect(agyAgentsAfterUninstall).toContain('# Antigravity Rules');
    expect(agyAgentsAfterUninstall).not.toContain('vigil-managed:start');

    expect(existsSync(plistPath)).toBe(false);
    const skillLinkExists = await lstat(path.join(claudeRoot, 'skills', 'vigil-handbook'))
      .then(() => true)
      .catch(() => false);
    expect(skillLinkExists).toBe(false);

    // 但本地手册真源与历史库保留
    expect(existsSync(vigilHandbookSkillPath({ homeDir: home }))).toBe(true);
    expect(existsSync(vigilHandbookDir({ homeDir: home }))).toBe(true);
  });

  it('CLI `artifacts status / migrate / uninstall` 子命令端到端可用', async () => {
    const home = await makeTempDir('vigil-cli-artifacts-');
    const codexRoot = path.join(home, '.codex');
    await mkdir(codexRoot, { recursive: true });
    await writeFile(
      path.join(codexRoot, 'AGENTS.md'),
      [
        '# Codex Global',
        '',
        '## SmartFlow 沉淀规范',
        '<!-- smartflow-asset: sf_cli_test_1 -->',
        '- **测试约定**：先跑 vitest 单测',
        '',
      ].join('\n'),
      'utf8',
    );

    const captureStdout = async (fn: () => Promise<number>): Promise<{ code: number; out: string }> => {
      let buf = '';
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        buf += typeof chunk === 'string' ? chunk : String(chunk);
        return true;
      });
      try {
        const code = await fn();
        return { code, out: buf };
      } finally {
        spy.mockRestore();
      }
    };

    // 1. status
    const statusRes = await captureStdout(() =>
      runCliMain(['artifacts', 'status', '--json', '--home', home]),
    );
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.out) as ManagedArtifactsSnapshot;
    expect(statusJson.summary.legacyCount).toBe(1);

    // 2. migrate
    const migrateRes = await captureStdout(() =>
      runCliMain(['artifacts', 'migrate', '--json', '--home', home]),
    );
    expect(migrateRes.code).toBe(0);
    const migrateJson = JSON.parse(migrateRes.out) as LegacyMigrationResult;
    expect(migrateJson.ok).toBe(true);
    expect(migrateJson.migratedRuleCount).toBe(1);
    expect(existsSync(vigilHandbookSkillPath({ homeDir: home }))).toBe(true);

    // 3. uninstall (default --external-only preserves handbook)
    const extRes = await captureStdout(() =>
      runCliMain(['artifacts', 'uninstall', '--json', '--home', home]),
    );
    expect(extRes.code).toBe(0);
    const extJson = JSON.parse(extRes.out) as ArtifactUninstallResult;
    expect(extJson.ok).toBe(true);
    expect(extJson.mode).toBe('external_only');
    expect(existsSync(vigilHandbookSkillPath({ homeDir: home }))).toBe(true);

    // 4. uninstall --purge-local-data removes local vigil handbook & manifest
    const purgeRes = await captureStdout(() =>
      runCliMain(['artifacts', 'uninstall', '--purge-local-data', '--json', '--home', home]),
    );
    expect(purgeRes.code).toBe(0);
    const purgeJson = JSON.parse(purgeRes.out) as ArtifactUninstallResult;
    expect(purgeJson.ok).toBe(true);
    expect(purgeJson.mode).toBe('purge_local_data');
    expect(existsSync(vigilHandbookDir({ homeDir: home }))).toBe(false);
    expect(existsSync(vigilManifestPath({ homeDir: home }))).toBe(false);
  });
});
