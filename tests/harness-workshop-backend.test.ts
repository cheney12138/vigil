import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuditHarnessEfficacy,
  emptyTokenAmount,
  type AuditHarnessEfficacyResult,
  type PlaybookAdoptionEvaluation,
} from '@smartflow/core';
import { SqliteTraceStore } from '@smartflow/adapters';

import {
  SqliteHarnessAdoptionRecorder,
  type HarnessAdoptionRecordInput,
  type HarnessAdoptionRecorderPort,
} from '../src/adapters/smartflow/harness-adoption-recorder.js';
import { HarnessWorkshopService } from '../src/adapters/smartflow/harness-workshop.js';
import { SmartFlowBackgroundSyncer } from '../src/app/daemon/smartflow-syncer.js';
import { SourceRegistry } from '../src/app/daemon/source-registry.js';
import {
  ALL_HARNESS_PLAYBOOK_IDS,
  VIGIL_MANAGED_END,
  buildHarnessPlaybookRuleLine,
  defaultClaudeStandaloneEfficiencyPath,
  defaultHarnessPackTargetPath,
  installHarnessPack,
  isHarnessPackInstalledSync,
  isHarnessPackPinnedToTopSync,
  promoteHarnessPackToTop,
  readInstalledHarnessPlaybooksSync,
  setHarnessPlaybookEnabled,
} from '../src/app/harness-pack.js';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import type { HarnessPlaybookId, HarnessWorkshopSnapshot, IpcServerMessage } from '../src/ports/index.js';

const tempDirs: string[] = [];
const originalSmartflowDbEnv = process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'];

async function makeTempDir(prefix = 'vigil-workshop-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestRegistry(
  home: string,
  options: {
    readonly adoptionRecorder?: HarnessAdoptionRecorderPort;
    readonly onLog?: (message: string) => void;
  } = {},
): SourceRegistry {
  return new SourceRegistry({
    tailers: {},
    homeDir: home,
    stateDir: path.join(home, '.agentpulse'),
    piDir: path.join(home, '.pi'),
    antigravityRoot: path.join(home, '.gemini', 'antigravity'),
    claudeRoot: path.join(home, '.claude'),
    codexRoot: path.join(home, '.codex'),
    workBuddyRoot: path.join(home, '.workbuddy'),
    piBeaconTargetPath: path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts'),
    agyHooksJsonPath: path.join(home, '.gemini', 'config', 'hooks.json'),
    claudeSettingsPath: path.join(home, '.claude', 'settings.json'),
    codexHooksPath: path.join(home, '.codex', 'hooks.json'),
    workBuddySettingsPath: path.join(home, '.workbuddy', 'settings.json'),
    cliDistPath: '/opt/vigil/cli.js',
    ...(options.adoptionRecorder === undefined
      ? {}
      : { adoptionRecorder: options.adoptionRecorder }),
    ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
  });
}

function seedEpisode(
  store: SqliteTraceStore,
  id: string,
  ts: number,
  opts: {
    readonly agent: 'claude' | 'pi' | 'antigravity';
    readonly files: readonly string[];
    readonly planned: boolean;
    readonly rework: boolean;
    readonly durationMs: number;
    readonly usedSubagent?: boolean;
    readonly projectKey?: string;
    readonly userPrompt?: string;
    readonly inputTokens?: number;
    readonly verifiedPass?: boolean;
  },
): void {
  const sid = `${opts.agent}:${id}`;
  const uId = `${sid}:u0`;
  const aId = `${sid}:a1`;
  const perFileDur = Math.max(100, Math.round(opts.durationMs / Math.max(1, opts.files.length)));

  const invocations = [
    ...(opts.planned
      ? [
          {
            invocationId: `${sid}:plan`,
            sessionId: sid,
            turnId: aId,
            seq: 0,
            timestamp: ts + 50,
            toolName: opts.agent === 'claude' ? 'todowrite' : 'update_steps',
            rawToolName: opts.agent === 'claude' ? 'TodoWrite' : 'update_steps',
            actionKind: 'other' as const,
            isError: 0,
            durationMs: 20,
          },
        ]
      : []),
    ...(opts.usedSubagent === true
      ? [
          {
            invocationId: `${sid}:sub`,
            sessionId: sid,
            turnId: aId,
            seq: 1,
            timestamp: ts + 80,
            toolName: 'agent',
            rawToolName: 'Agent',
            actionKind: 'other' as const,
            isError: 0,
            durationMs: 50,
          },
        ]
      : []),
    ...opts.files.map((filePath, idx) => ({
      invocationId: `${sid}:e${idx + 1}`,
      sessionId: sid,
      turnId: aId,
      seq: idx + 2,
      timestamp: ts + 100 + idx * 100,
      toolName: 'edit',
      rawToolName: 'Edit',
      actionKind: 'file_mutate' as const,
      primaryTarget: filePath,
      isError: 0,
      durationMs: perFileDur,
    })),
    ...(opts.rework
      ? [
          {
            invocationId: `${sid}:vfail`,
            sessionId: sid,
            turnId: aId,
            seq: opts.files.length + 3,
            timestamp: ts + 500,
            toolName: 'bash',
            rawToolName: 'Bash',
            actionKind: 'exec' as const,
            rawCommand: 'npm test',
            cmdSkeleton: 'npm test',
            isError: 1,
            durationMs: 300,
          },
          {
            invocationId: `${sid}:efix`,
            sessionId: sid,
            turnId: aId,
            seq: opts.files.length + 4,
            timestamp: ts + 600,
            toolName: 'edit',
            rawToolName: 'Edit',
            actionKind: 'file_mutate' as const,
            primaryTarget: opts.files[0]!,
            isError: 0,
            durationMs: 200,
          },
        ]
      : []),
    ...(opts.verifiedPass
      ? [
          {
            invocationId: `${sid}:vpass`,
            sessionId: sid,
            turnId: aId,
            seq: opts.files.length + 5,
            timestamp: ts + 700,
            toolName: 'bash',
            rawToolName: 'Bash',
            actionKind: 'exec' as const,
            rawCommand: 'npm test',
            cmdSkeleton: 'npm test',
            isError: 0,
            durationMs: 200,
          },
        ]
      : []),
  ];

  store.commitFileBatch(
    {
      filePath: `/tmp/${id}.jsonl`,
      agent: opts.agent,
      fileSize: 100,
      mtimeMs: ts,
      byteOffset: 100,
      lastSyncedAt: ts,
    },
    {
      session: {
        sessionId: sid,
        agent: opts.agent,
        filePath: `/tmp/${id}.jsonl`,
        cwd: '/repo',
        projectKey: opts.projectKey ?? 'demo',
        startedAt: ts,
        lastActiveAt: ts + opts.durationMs,
      },
      turns: [
        {
          turnId: uId,
          sessionId: sid,
          seq: 0,
          role: 'user',
          timestamp: ts,
          textContent: opts.userPrompt ?? `Task ${id}`,
          tokens: emptyTokenAmount(),
        },
        {
          turnId: aId,
          sessionId: sid,
          seq: 1,
          role: 'assistant',
          timestamp: ts + opts.durationMs,
          tokens:
            opts.inputTokens !== undefined && opts.inputTokens > 0
              ? { burn: { input: opts.inputTokens, output: 0 }, cache: { read: 0, write: 0 } }
              : emptyTokenAmount(),
        },
      ],
      invocations,
      pendingResults: [],
      newByteOffset: 100,
    },
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalSmartflowDbEnv === undefined) {
    delete process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'];
  } else {
    process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'] = originalSmartflowDbEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 4B Harness Workshop Backend', () => {
  it('1. harness-pack preserves backward compatibility, partial playbooks fence, and clean removal', async () => {
    const home = await makeTempDir();
    const targetPath = defaultHarnessPackTargetPath('claude-code', { homeDir: home });
    const userPrelude = '# Team Rules\n\n- Always run typecheck before delivery.\n';
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, userPrelude, 'utf8');

    // Full v2 install -> recognized as all 4 playbooks enabled (Claude Code uses @import)
    const v1 = await installHarnessPack({ sourceId: 'claude-code', homeDir: home });
    expect(v1.installed).toBe(true);
    expect(isHarnessPackInstalledSync(targetPath)).toBe(true);
    expect(readInstalledHarnessPlaybooksSync(targetPath)).toEqual(ALL_HARNESS_PLAYBOOK_IDS);
    const fullContent = await readFile(targetPath, 'utf8');
    expect(fullContent).toContain('<!-- vigil-managed:start v=2 mode=import');
    expect(fullContent).toContain('@~/.vigil/agents/claude-code.md');
    expect(fullContent).toContain(VIGIL_MANAGED_END);
    expect(existsSync(defaultClaudeStandaloneEfficiencyPath({ homeDir: home }))).toBe(true);

    // Disable single playbook -> writes playbooks=... fence (comma-separated) and keeps user content intact
    const afterDisableOne = await setHarnessPlaybookEnabled({
      sourceId: 'claude-code',
      playbookId: 'small-task-fast-path',
      enabled: false,
      targetPath,
    });
    expect(afterDisableOne.installed).toBe(true);
    expect(afterDisableOne.changed).toBe(true);
    expect(afterDisableOne.packVersion).toBe(
      'v2:checklist-anchoring,disjoint-parallel-subagents,targeted-verify-first',
    );
    expect(afterDisableOne.enabledPlaybooks).toEqual([
      'checklist-anchoring',
      'disjoint-parallel-subagents',
      'targeted-verify-first',
    ]);
    expect(isHarnessPackInstalledSync(targetPath)).toBe(true);
    expect(readInstalledHarnessPlaybooksSync(targetPath)).toEqual([
      'checklist-anchoring',
      'disjoint-parallel-subagents',
      'targeted-verify-first',
    ]);

    const partialContent = await readFile(targetPath, 'utf8');
    expect(partialContent).toContain(
      '<!-- vigil-managed:start v=2 playbooks=checklist-anchoring,disjoint-parallel-subagents,targeted-verify-first -->',
    );
    expect(partialContent).toContain(userPrelude.trim());
    expect(partialContent).not.toContain(
      buildHarnessPlaybookRuleLine('claude-code', 'small-task-fast-path'),
    );
    expect(partialContent).toContain(
      buildHarnessPlaybookRuleLine('claude-code', 'checklist-anchoring'),
    );
    expect(partialContent).toContain(
      buildHarnessPlaybookRuleLine('claude-code', 'targeted-verify-first'),
    );

    // Disable remaining playbooks one by one -> fence removed without touching user content
    const afterDisableTwo = await setHarnessPlaybookEnabled({
      sourceId: 'claude-code',
      playbookId: 'disjoint-parallel-subagents',
      enabled: false,
      targetPath,
    });
    expect(afterDisableTwo.enabledPlaybooks).toEqual([
      'checklist-anchoring',
      'targeted-verify-first',
    ]);

    const afterDisableThree = await setHarnessPlaybookEnabled({
      sourceId: 'claude-code',
      playbookId: 'checklist-anchoring',
      enabled: false,
      targetPath,
    });
    expect(afterDisableThree.enabledPlaybooks).toEqual(['targeted-verify-first']);

    const afterDisableAll = await setHarnessPlaybookEnabled({
      sourceId: 'claude-code',
      playbookId: 'targeted-verify-first',
      enabled: false,
      targetPath,
    });
    expect(afterDisableAll.installed).toBe(false);
    expect(afterDisableAll.changed).toBe(true);
    expect(afterDisableAll.enabledPlaybooks).toEqual([]);
    expect(isHarnessPackInstalledSync(targetPath)).toBe(false);
    expect(readInstalledHarnessPlaybooksSync(targetPath)).toEqual([]);
    expect(await readFile(targetPath, 'utf8')).toBe(userPrelude);
  });

  it('2. SourceRegistry set_harness_playbook writes rule, installs Pi beacon, and records adoption', async () => {
    const home = await makeTempDir();
    const recorded: HarnessAdoptionRecordInput[] = [];
    const registry = createTestRegistry(home, {
      adoptionRecorder: {
        record(input) {
          recorded.push(input);
        },
      },
    });

    const piAgentsPath = path.join(home, '.pi', 'agent', 'AGENTS.md');
    const piBeaconPath = path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts');

    const res = await registry.applyControl({
      sourceId: 'pi',
      op: 'set_harness_playbook',
      playbookId: 'checklist-anchoring',
      enabled: true,
    });

    expect(res.ok).toBe(true);
    expect(res.message).toContain('update_steps');
    expect(existsSync(piBeaconPath)).toBe(true);
    expect(registry.getInstalledHarnessPlaybooks('pi')).toEqual(['checklist-anchoring']);

    const content = await readFile(piAgentsPath, 'utf8');
    expect(content).toContain('<!-- vigil-managed:start v=2 playbooks=checklist-anchoring -->');
    expect(content).toContain(buildHarnessPlaybookRuleLine('pi', 'checklist-anchoring'));
    expect(content).not.toContain(buildHarnessPlaybookRuleLine('pi', 'small-task-fast-path'));

    expect(recorded).toEqual([
      {
        agent: 'pi',
        packVersion: 'v2:checklist-anchoring',
        action: 'enabled',
        targetPath: '~/.pi/agent/AGENTS.md',
        note: 'workshop',
      },
    ]);

    // Antigravity set_harness_playbook writes ~/.gemini/config/AGENTS.md and records adoption
    const agyAgentsPath = path.join(home, '.gemini', 'config', 'AGENTS.md');
    const agyRes = await registry.applyControl({
      sourceId: 'antigravity',
      op: 'set_harness_playbook',
      playbookId: 'checklist-anchoring',
      enabled: true,
    });
    expect(agyRes.ok).toBe(true);
    expect(registry.getInstalledHarnessPlaybooks('antigravity')).toEqual(['checklist-anchoring']);
    const agyContent = await readFile(agyAgentsPath, 'utf8');
    expect(agyContent).toContain('<!-- vigil-managed:start v=2 playbooks=checklist-anchoring -->');
    expect(agyContent).toContain('`update_steps`');
    expect(recorded[1]).toEqual({
      agent: 'antigravity',
      packVersion: 'v2:checklist-anchoring',
      action: 'enabled',
      targetPath: '~/.gemini/config/AGENTS.md',
      note: 'workshop',
    });

    // Unsupported source fails cleanly
    expect(registry.getInstalledHarnessPlaybooks('unknown-source' as never)).toEqual([]);
    const unknownRes = await registry.applyControl({
      sourceId: 'unknown-source' as never,
      op: 'set_harness_playbook',
      playbookId: 'checklist-anchoring',
      enabled: true,
    });
    expect(unknownRes.ok).toBe(false);
  });

  it('3. HarnessWorkshopService cold start without trace.db transitions idle -> analyzing -> ready', async () => {
    const home = await makeTempDir();
    const registry = createTestRegistry(home);
    const missingDbPath = path.join(home, '.smartflow', 'missing-trace.db');
    const broadcasts: HarnessWorkshopSnapshot[] = [];

    const service = new HarnessWorkshopService({
      dbPath: missingDbPath,
      resolvePlaybooksForSource: (sourceId) => registry.getInstalledHarnessPlaybooks(sourceId),
      onUpdate: (snapshot) => broadcasts.push(snapshot),
    });

    const initial = service.getSnapshot();
    expect(initial.status).toBe('idle');
    expect(initial.playbooks).toHaveLength(2);
    expect(initial.playbooks.map((p) => p.id)).toEqual([
      'small-task-fast-path',
      'disjoint-parallel-subagents',
    ]);
    expect(initial.playbooks[0]?.agents).toHaveLength(7);
    expect(initial.playbooks[0]?.agents.some((ag) => ag.sourceId === 'antigravity')).toBe(true);
    expect(initial.playbooks[0]?.agents[0]?.rulePreview.length).toBeGreaterThan(0);

    const ready = await service.refresh();
    expect(existsSync(missingDbPath)).toBe(false);
    expect(broadcasts.map((s) => s.status)).toEqual(['analyzing', 'ready']);
    expect(ready.status).toBe('ready');
    expect(ready.scannedSessions).toBe(0);
    expect(ready.errorMessage).toBeUndefined();
    expect(ready.playbooks).toHaveLength(2);
    for (const pb of ready.playbooks) {
      expect(pb.evidenceReady).toBe(false);
      expect(pb.agents).toHaveLength(7);
      for (const ag of pb.agents) {
        expect(ag.rulePreview).toBe(buildHarnessPlaybookRuleLine(ag.sourceId as 'pi', pb.id));
        expect(ag.abStatus).toBe('untracked');
      }
      const agyAgent = pb.agents.find((ag) => ag.sourceId === 'antigravity');
      expect(agyAgent?.targetPath).toBe('~/.gemini/config/AGENTS.md');
    }
  });

  it('4. HarnessWorkshopService debounces concurrent refresh() calls to a single scan', async () => {
    const home = await makeTempDir();
    const registry = createTestRegistry(home);
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const executeSpy = vi.spyOn(AuditHarnessEfficacy.prototype, 'execute');
    const broadcasts: HarnessWorkshopSnapshot[] = [];

    const service = new HarnessWorkshopService({
      dbPath,
      cliPath: path.join(home, 'missing-smartflow-cli.js'),
      resolvePlaybooksForSource: (sourceId) => registry.getInstalledHarnessPlaybooks(sourceId),
      onUpdate: (snapshot) => broadcasts.push(snapshot),
    });

    const [snap1, snap2] = await Promise.all([service.refresh(), service.refresh()]);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(broadcasts.map((s) => s.status)).toEqual(['analyzing', 'ready']);
    expect(snap1).toBe(snap2);
    expect(snap1.status).toBe('ready');

    // syncLocalPlaybookStates broadcasts only when disk state changes
    expect(service.syncLocalPlaybookStates()).toBe(snap1);
    await registry.applyControl({
      sourceId: 'codex',
      op: 'set_harness_playbook',
      playbookId: 'small-task-fast-path',
      enabled: true,
    });
    const synced = service.syncLocalPlaybookStates();
    expect(broadcasts).toHaveLength(3);
    const smallTaskCodex = synced.playbooks
      .find((p) => p.id === 'small-task-fast-path')
      ?.agents.find((a) => a.sourceId === 'codex');
    expect(smallTaskCodex?.enabled).toBe(true);
  });

  it('5. HarnessWorkshopService integrates SqliteTraceStore cohorts, DAG evidence, claude-code -> claude A/B, and insights', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const recorder = new SqliteHarnessAdoptionRecorder({ dbPath });
    const registry = createTestRegistry(home, { adoptionRecorder: recorder });

    // Enable claude-code disjoint-parallel-subagents so disk state + adoption event exist
    const enableRes = await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_harness_playbook',
      playbookId: 'disjoint-parallel-subagents',
      enabled: true,
    });
    expect(enableRes.ok).toBe(true);

    const store = new SqliteTraceStore(dbPath);
    const adoptions = store.listHarnessAdoptions({ agent: 'claude-code' });
    expect(adoptions).toHaveLength(1);
    const adoptedAt = adoptions[0]!.adoptedAt;

    try {
      // Seed 3 M-scale episodes BEFORE adoption (unplanned, rework, serial disjoint files)
      seedEpisode(store, 'before-m1', adoptedAt - 200_000, {
        agent: 'claude',
        files: ['/repo/src/a1.ts', '/repo/src/a2.ts', '/repo/src/a3.ts'],
        planned: false,
        rework: true,
        durationMs: 60_000,
        inputTokens: 30_000,
      });
      seedEpisode(store, 'before-m2', adoptedAt - 150_000, {
        agent: 'claude',
        files: ['/repo/src/b1.ts', '/repo/src/b2.ts', '/repo/src/b3.ts'],
        planned: false,
        rework: true,
        durationMs: 60_000,
        inputTokens: 30_000,
      });
      seedEpisode(store, 'before-m3', adoptedAt - 100_000, {
        agent: 'claude',
        files: ['/repo/src/c1.ts', '/repo/src/c2.ts', '/repo/src/c3.ts'],
        planned: false,
        rework: true,
        durationMs: 60_000,
        inputTokens: 30_000,
      });

      // Seed 2 M-scale episodes AFTER adoption (disjoint subagent, no rework, verified pass, faster)
      seedEpisode(store, 'after-m1', adoptedAt + 10_000, {
        agent: 'claude',
        files: ['/repo/src/d1.ts', '/repo/src/d2.ts', '/repo/src/d3.ts'],
        planned: true,
        usedSubagent: true,
        rework: false,
        verifiedPass: true,
        durationMs: 36_000,
        inputTokens: 15_000,
      });
      seedEpisode(store, 'after-m2', adoptedAt + 50_000, {
        agent: 'claude',
        files: ['/repo/src/e1.ts', '/repo/src/e2.ts', '/repo/src/e3.ts'],
        planned: true,
        usedSubagent: true,
        rework: false,
        verifiedPass: true,
        durationMs: 36_000,
        inputTokens: 15_000,
      });

      // Seed 2 S-scale episodes
      seedEpisode(store, 'small-s1', adoptedAt + 70_000, {
        agent: 'claude',
        files: ['/repo/src/s1.ts'],
        planned: false,
        rework: false,
        durationMs: 1_500,
      });
      seedEpisode(store, 'small-s2', adoptedAt + 80_000, {
        agent: 'claude',
        files: ['/repo/src/s2.ts'],
        planned: false,
        rework: false,
        durationMs: 1_500,
      });
    } finally {
      store.close();
    }

    const broadcasts: HarnessWorkshopSnapshot[] = [];
    const service = new HarnessWorkshopService({
      dbPath,
      days: 30,
      minSamples: 2,
      now: () => adoptedAt + 120_000,
      resolvePlaybooksForSource: (sourceId) => registry.getInstalledHarnessPlaybooks(sourceId),
      onUpdate: (snapshot) => broadcasts.push(snapshot),
    });

    const snapshot = await service.refresh();
    expect(broadcasts.map((s) => s.status)).toEqual(['analyzing', 'ready']);
    expect(snapshot.status).toBe('ready');
    expect(snapshot.scannedSessions).toBe(7);
    expect(snapshot.scaleCounts).toEqual({ S: 2, M: 5, L: 0 });

    // Matrix rows populated
    expect(snapshot.matrix.length).toBeGreaterThanOrEqual(2);
    const claudeMRow = snapshot.matrix.find((r) => r.agent === 'claude' && r.scale === 'M');
    expect(claudeMRow).toBeDefined();
    expect(claudeMRow?.sampleCount).toBe(5);
    expect(claudeMRow?.parallelizableRate).toBeCloseTo(0.6, 5);
    expect(claudeMRow?.medianSpeedup).toBeGreaterThan(1.5);
    expect(claudeMRow?.medianTokensPerFile).toBe(10_000);
    expect(claudeMRow?.verifiedPassRate).toBeCloseTo(0.4, 5);

    // Playbook evidence & human-readable copy checks (converged to 2 pure soft habits)
    expect(snapshot.playbooks).toHaveLength(2);

    const parallelPb = snapshot.playbooks.find((p) => p.id === 'disjoint-parallel-subagents')!;
    expect(parallelPb.evidenceReady).toBe(true);
    expect(parallelPb.evidenceSummary).toContain('互不相干的文件');
    expect(parallelPb.evidenceSummary).toContain('提速');
    expect(parallelPb.painPointHeadline).toContain('彼此无依赖');
    expect(parallelPb.whyRecommended).not.toMatch(/DAG|M\/L|S\s*桶|Playbook/i);
    expect(parallelPb.cases).toHaveLength(3);
    expect(parallelPb.cases?.[0]?.fileGroups?.length).toBeGreaterThanOrEqual(2);
    expect(parallelPb.cases?.[0]?.fileGroups?.flat().every((f) => !f.includes('/'))).toBe(true);
    expect(parallelPb.cases?.[0]?.estimatedSavedLabel).toMatch(/^预计可省 \d+(\.\d+)?[sm]$/);
    expect(JSON.stringify(snapshot.playbooks)).not.toMatch(/\d+ms/);
    expect(JSON.stringify(snapshot.playbooks)).not.toMatch(/S\s*规模|S\s*桶|M\/L|Playbook/i);

    const smallPb = snapshot.playbooks.find((p) => p.id === 'small-task-fast-path')!;
    expect(smallPb.evidenceReady).toBe(true);
    expect(smallPb.evidenceSummary).toContain('1~2 个文件的小改');
    expect(smallPb.painPointHeadline).toContain('1~2 个文件');

    // claude-code -> claude A/B evaluation attached accurately
    const claudeParallelState = parallelPb.agents.find((a) => a.sourceId === 'claude-code')!;
    expect(claudeParallelState.enabled).toBe(true);
    expect(claudeParallelState.abStatus).toBe('evaluated');
    expect(claudeParallelState.abVerdict).toBe('effective');
    expect(claudeParallelState.abSampleProgress).toBe('2/2');
    expect(claudeParallelState.abComplianceRate).toBe(1);
    expect(claudeParallelState.abNetBenefitScore).toBeGreaterThan(0.3);
    expect(claudeParallelState.abRecommendation).toBeTruthy();
    expect(claudeParallelState.abRecommendation).not.toMatch(/M\/L|S\s*桶|Playbook/i);

    // Untracked agent stays untracked
    const codexState = parallelPb.agents.find((a) => a.sourceId === 'codex')!;
    expect(codexState.enabled).toBe(false);
    expect(codexState.abStatus).toBe('untracked');

    // Insights ONLY retain A/B alerts and positive validations (no obscure cohort info entries)
    expect(snapshot.insights.some((i) => i.severity === 'info')).toBe(false);
    expect(
      snapshot.insights.some(
        (i) => i.severity === 'positive' && i.agent === 'claude' && i.kind === 'ab_effective',
      ),
    ).toBe(true);
  });

  it('6. HarnessWorkshopService builds per-agent recommendations, resolves parallel-rework anomaly, preserves privacy, and updates recommendationCount', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const registry = createTestRegistry(home);
    const store = new SqliteTraceStore(dbPath);
    const baseTs = 1_700_100_000_000;

    try {
      // Antigravity: always plans on M-scale, 0% rework (reference group)
      for (let i = 0; i < 3; i++) {
        seedEpisode(store, `agy-m${i}`, baseTs + i * 10_000, {
          agent: 'antigravity',
          files: [`/Users/secret/work/agy_${i}_1.ts`, `/Users/secret/work/agy_${i}_2.ts`, `/Users/secret/work/agy_${i}_3.ts`],
          planned: true,
          rework: false,
          durationMs: 120_000,
          projectKey: 'agentBuild',
          userPrompt: 'CONFIDENTIAL_PROMPT_AGY',
        });
      }

      // Pi: M-scale never plans, 2/4 serial with rework=false, 2/4 parallelized with rework=true (parallel rework anomaly!)
      for (let i = 0; i < 2; i++) {
        seedEpisode(store, `pi-serial-${i}`, baseTs + 50_000 + i * 10_000, {
          agent: 'pi',
          files: [`/Users/secret/work/pi_s${i}_1.ts`, `/Users/secret/work/pi_s${i}_2.ts`, `/Users/secret/work/pi_s${i}_3.ts`],
          planned: false,
          usedSubagent: false,
          rework: false,
          durationMs: 180_000,
          projectKey: 'vigil',
          userPrompt: 'CONFIDENTIAL_PROMPT_PI_SERIAL',
        });
      }
      for (let i = 0; i < 2; i++) {
        seedEpisode(store, `pi-par-${i}`, baseTs + 80_000 + i * 10_000, {
          agent: 'pi',
          files: [`/Users/secret/work/pi_p${i}_1.ts`, `/Users/secret/work/pi_p${i}_2.ts`, `/Users/secret/work/pi_p${i}_3.ts`],
          planned: false,
          usedSubagent: true,
          rework: true,
          durationMs: 240_000,
          projectKey: 'vigil',
          userPrompt: 'CONFIDENTIAL_PROMPT_PI_PAR',
        });
      }

      // Claude: M-scale never plans, serial disjoint, high rework -> recommends both checklist & parallel
      for (let i = 0; i < 3; i++) {
        seedEpisode(store, `claude-m${i}`, baseTs + 120_000 + i * 10_000, {
          agent: 'claude',
          files: [`/Users/secret/work/cl_${i}_1.ts`, `/Users/secret/work/cl_${i}_2.ts`, `/Users/secret/work/cl_${i}_3.ts`],
          planned: false,
          usedSubagent: false,
          rework: true,
          durationMs: 420_000,
          projectKey: 'smartflow',
          userPrompt: 'CONFIDENTIAL_PROMPT_CLAUDE_M',
        });
      }

      // Claude S-scale: 2 fast direct edits vs 2 slow planned edits (6x slower!)
      for (let i = 0; i < 2; i++) {
        seedEpisode(store, `claude-s-fast-${i}`, baseTs + 200_000 + i * 10_000, {
          agent: 'claude',
          files: [`/Users/secret/work/fast_${i}.ts`],
          planned: false,
          rework: false,
          durationMs: 2_000,
          projectKey: 'smartflow',
          userPrompt: 'CONFIDENTIAL_PROMPT_FAST',
        });
        seedEpisode(store, `claude-s-slow-${i}`, baseTs + 230_000 + i * 10_000, {
          agent: 'claude',
          files: [`/Users/secret/work/slow_${i}.ts`],
          planned: true,
          rework: false,
          durationMs: 180_000,
          projectKey: 'smartflow',
          userPrompt: 'CONFIDENTIAL_PROMPT_SLOW',
        });
      }
    } finally {
      store.close();
    }

    const service = new HarnessWorkshopService({
      dbPath,
      days: 30,
      minSamples: 2,
      now: () => baseTs + 400_000,
      resolvePlaybooksForSource: (sourceId) => registry.getInstalledHarnessPlaybooks(sourceId),
    });

    const snapshot = await service.refresh();
    expect(snapshot.playbooks).toHaveLength(2);
    expect(snapshot.recommendationCount).toBe(2);

    const parallelPb = snapshot.playbooks.find((p) => p.id === 'disjoint-parallel-subagents')!;
    expect(parallelPb.whyRecommended).toContain('Pi');
    expect(parallelPb.whyRecommended).toContain('独占文件列表');
    expect(parallelPb.agents.find((a) => a.sourceId === 'pi')?.recommendReason).toContain('文件互斥约束');
    expect(parallelPb.agents.find((a) => a.sourceId === 'claude-code')?.recommended).toBe(true);
    expect(parallelPb.agents.find((a) => a.sourceId === 'codex')?.recommended).toBeUndefined();

    const smallPb = snapshot.playbooks.find((p) => p.id === 'small-task-fast-path')!;
    expect(smallPb.whyRecommended).toContain('倍');
    expect(smallPb.cases?.length).toBeGreaterThanOrEqual(2);
    expect(smallPb.cases?.[0]?.highlightTag).toContain('3.0m');
    expect(smallPb.cases?.[0]?.summary).toContain('slow_');
    expect(smallPb.agents.find((a) => a.sourceId === 'claude-code')?.recommended).toBe(true);

    // Privacy: no user prompts and no local directory prefixes leaked in cases/snapshot
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('CONFIDENTIAL_PROMPT');
    expect(serialized).not.toContain('/Users/secret/');

    // Enable small-task-fast-path for claude-code -> recommendationCount drops from 2 to 1
    await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_harness_playbook',
      playbookId: 'small-task-fast-path',
      enabled: true,
    });
    const synced = service.syncLocalPlaybookStates();
    expect(synced.recommendationCount).toBe(1);
  });

  it('7. refresh({ forceSync: true }) invokes syncBeforeAudit before async auditRunner & CLI runner', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const callOrder: string[] = [];
    const minimalAudit: AuditHarnessEfficacyResult = {
      durationMs: 12,
      days: 30,
      sinceMs: 0,
      minSamples: 5,
      scannedSessions: 3,
      totalEpisodes: 4,
      readOnlyEpisodes: 1,
      mutatingEpisodes: 3,
      scaleCounts: { S: 1, M: 2, L: 0 },
      report: {
        minSamples: 5,
        matrix: [],
        internalComparisons: [],
        insights: [],
      },
      topParallelizableEpisodes: [],
      topUnplannedReworkEpisodes: [],
      topSmallTaskOverheadEpisodes: [],
      topUnverifiedMutationEpisodes: [],
      abReport: {
        minSamples: 5,
        trackedAgents: 0,
        activeAgents: 0,
        events: [],
        evaluations: [],
        playbookEvaluations: [],
      },
    };

    const service = new HarnessWorkshopService({
      dbPath,
      resolvePlaybooksForSource: () => [],
      syncBeforeAudit: async () => {
        callOrder.push('sync');
      },
      auditRunner: async (args) => {
        callOrder.push(`audit:${args.dbPath}:${args.days}:${args.minSamples}`);
        return minimalAudit;
      },
    });

    await service.refresh();
    expect(callOrder).toEqual([`audit:${dbPath}:30:5`]);

    callOrder.length = 0;
    const syncedSnapshot = await service.refresh({ days: 14, forceSync: true });
    expect(callOrder).toEqual(['sync', `audit:${dbPath}:14:5`]);
    expect(syncedSnapshot.status).toBe('ready');
    expect(syncedSnapshot.scannedSessions).toBe(3);

    // Child-process CLI spawn path works asynchronously with --ab --json --db
    const mockCliPath = path.join(home, 'mock-smartflow-cli.mjs');
    await writeFile(
      mockCliPath,
      [
        'const args = process.argv.slice(2);',
        `if (!args.includes('harness-audit') || !args.includes('--ab') || !args.includes('--json')) process.exit(2);`,
        `process.stdout.write(${JSON.stringify(JSON.stringify(minimalAudit))});`,
      ].join('\n'),
      'utf8',
    );
    const cliService = new HarnessWorkshopService({
      dbPath,
      cliPath: mockCliPath,
      resolvePlaybooksForSource: () => [],
    });
    const cliSnapshot = await cliService.refresh();
    expect(cliSnapshot.status).toBe('ready');
    expect(cliSnapshot.scannedSessions).toBe(3);
  });

  it('8. maps independent PlaybookAdoptionEvaluations, suppresses negative-score rollback warnings & jargon, and emits actionable non-negative warnings', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const enabledMap = new Map<string, HarnessPlaybookId[]>([
      ['claude-code', ['disjoint-parallel-subagents']],
      ['pi', ['disjoint-parallel-subagents', 'small-task-fast-path']],
      ['codex', ['disjoint-parallel-subagents']],
    ]);

    const playbookEvaluations: PlaybookAdoptionEvaluation[] = [
      {
        agent: 'claude',
        playbookId: 'disjoint-parallel-subagents',
        isActive: true,
        adoptedAt: 1000,
        disabledAt: null,
        status: 'evaluated',
        verdict: 'rollback_recommended',
        minSamples: 5,
        afterSampleCount: 6,
        beforeSampleCount: 7,
        complianceRate: 0.8,
        complianceDelta: 0.4,
        netBenefitScore: -0.0529,
        evidenceSummary: '返工 +12%、单文件耗时 +15%',
        warnings: ['Playbook disjoint-parallel-subagents M/L 净收益分为 -0.0529（<-0.05），采纳后返工/纠偏或耗时出现退化。'],
        recommendation: 'M/L 净收益为负，建议调高触发门槛或回退/卸载该 Playbook。',
      },
      // Inactive in DB: must emit zero ghost warning
      {
        agent: 'codex',
        playbookId: 'disjoint-parallel-subagents',
        isActive: false,
        adoptedAt: 1000,
        disabledAt: 2000,
        status: 'evaluated',
        verdict: 'low_compliance',
        minSamples: 5,
        afterSampleCount: 6,
        beforeSampleCount: 7,
        complianceRate: 0.1,
        complianceDelta: -0.1,
        netBenefitScore: 0,
        warnings: ['已关闭规则的幽灵告警'],
        recommendation: '已关闭',
      },
      // Active in DB but not enabled on disk: must emit zero ghost warning
      {
        agent: 'workbuddy',
        playbookId: 'disjoint-parallel-subagents',
        isActive: true,
        adoptedAt: 1000,
        disabledAt: null,
        status: 'evaluated',
        verdict: 'low_compliance',
        minSamples: 5,
        afterSampleCount: 6,
        beforeSampleCount: 7,
        complianceRate: 0.1,
        complianceDelta: -0.1,
        netBenefitScore: 0,
        warnings: ['磁盘未开启规则的幽灵告警'],
        recommendation: '不应出现',
      },
      // claude tighten_small_task_floor with small-task-fast-path NOT enabled -> enable_small_task_guard
      {
        agent: 'claude',
        playbookId: 'small-task-fast-path',
        isActive: true,
        adoptedAt: 1000,
        disabledAt: null,
        status: 'evaluated',
        verdict: 'tighten_small_task_floor',
        minSamples: 5,
        afterSampleCount: 5,
        beforeSampleCount: 5,
        complianceRate: 0.6,
        complianceDelta: null,
        netBenefitScore: -0.1,
        warnings: ['S 桶单文件耗时上升 40%'],
        recommendation: '建议收紧 S 桶 1~2 文件复杂度下限，避免小活过度仪式感。',
      },
      // pi tighten_small_task_floor with small-task-fast-path ALREADY enabled -> rollback_playbook
      {
        agent: 'pi',
        playbookId: 'small-task-fast-path',
        isActive: true,
        adoptedAt: 1000,
        disabledAt: null,
        status: 'evaluated',
        verdict: 'tighten_small_task_floor',
        minSamples: 5,
        afterSampleCount: 5,
        beforeSampleCount: 5,
        complianceRate: 0.6,
        complianceDelta: null,
        netBenefitScore: -0.1,
        warnings: ['S 桶已开护栏仍变慢'],
        recommendation: 'S 桶单文件耗时出现退化，建议收紧小任务快车道阈值。',
      },
      // active codex low_compliance -> emits warning with playbookId
      {
        agent: 'codex',
        playbookId: 'disjoint-parallel-subagents',
        isActive: true,
        adoptedAt: 1000,
        disabledAt: null,
        status: 'evaluated',
        verdict: 'low_compliance',
        minSamples: 5,
        afterSampleCount: 5,
        beforeSampleCount: 5,
        complianceRate: 0.15,
        complianceDelta: -0.1,
        netBenefitScore: 0,
        warnings: ['Playbook disjoint-parallel-subagents 遵循率低'],
        recommendation: 'M/L 规则遵循率低于阈值，建议精简规则位置。',
      },
    ];

    const auditResult: AuditHarnessEfficacyResult = {
      durationMs: 10,
      days: 30,
      sinceMs: 0,
      minSamples: 5,
      scannedSessions: 10,
      totalEpisodes: 10,
      readOnlyEpisodes: 0,
      mutatingEpisodes: 10,
      scaleCounts: { S: 4, M: 6, L: 0 },
      report: {
        minSamples: 5,
        matrix: [],
        internalComparisons: [],
        insights: [],
      },
      topParallelizableEpisodes: [
        {
          episodeId: 'ep-save-18s',
          sessionId: 'claude:ep-save-18s',
          agent: 'claude',
          projectKey: 'demo',
          startedAt: 1000,
          scale: 'M',
          parallelComponentCount: 3,
          uniqueMutatedFiles: ['/repo/a.ts', '/repo/b.ts', '/repo/c.ts'],
          components: [
            { componentId: 'c1', touchedFiles: ['/repo/a.ts'], nodeCount: 1, mutationCount: 1, toolDurationMs: 10_000, llmDurationMs: 0, durationMs: 10_000 },
            { componentId: 'c2', touchedFiles: ['/repo/b.ts'], nodeCount: 1, mutationCount: 1, toolDurationMs: 10_000, llmDurationMs: 0, durationMs: 10_000 },
            { componentId: 'c3', touchedFiles: ['/repo/c.ts'], nodeCount: 1, mutationCount: 1, toolDurationMs: 10_000, llmDurationMs: 0, durationMs: 10_000 },
          ],
          serialDurationMs: 38_000,
          criticalPathDurationMs: 10_000,
          estimatedSavedMs: 18_000,
          theoreticalSpeedup: 1.9,
          reworkCount: 0,
          hasUserCorrection: false,
        },
        {
          episodeId: 'ep-save-sub5s',
          sessionId: 'claude:ep-save-sub5s',
          agent: 'claude',
          projectKey: 'demo',
          startedAt: 2000,
          scale: 'M',
          parallelComponentCount: 2,
          uniqueMutatedFiles: ['/repo/x.ts', '/repo/y.ts'],
          components: [
            { componentId: 'c1', touchedFiles: ['/repo/x.ts'], nodeCount: 1, mutationCount: 1, toolDurationMs: 9_999, llmDurationMs: 0, durationMs: 9_999 },
            { componentId: 'c2', touchedFiles: ['/repo/y.ts'], nodeCount: 1, mutationCount: 1, toolDurationMs: 9_999, llmDurationMs: 0, durationMs: 9_999 },
          ],
          serialDurationMs: 19_998,
          criticalPathDurationMs: 9_999,
          estimatedSavedMs: 4_999,
          theoreticalSpeedup: 1.33,
          reworkCount: 0,
          hasUserCorrection: false,
        },
      ],
      topUnplannedReworkEpisodes: [],
      topSmallTaskOverheadEpisodes: [],
      topUnverifiedMutationEpisodes: [],
      abReport: {
        minSamples: 5,
        trackedAgents: 3,
        activeAgents: 2,
        events: [],
        evaluations: [],
        playbookEvaluations,
      },
    };

    const service = new HarnessWorkshopService({
      dbPath,
      resolvePlaybooksForSource: (sourceId) => enabledMap.get(sourceId) ?? [],
      auditRunner: async () => auditResult,
    });

    const snapshot = await service.refresh();
    expect(snapshot.playbooks).toHaveLength(2);

    // Independent per-playbook A/B state
    const parallelClaude = snapshot.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'claude-code')!;
    expect(parallelClaude.abStatus).toBe('evaluated');
    expect(parallelClaude.abVerdict).toBe('rollback_recommended');
    expect(parallelClaude.abSampleProgress).toBe('6/5');
    expect(parallelClaude.abComplianceRate).toBe(0.8);
    expect(parallelClaude.abBeforeComplianceRate).toBe(0.4);
    expect(parallelClaude.abRecommendation).not.toMatch(/M\/L|S\s*桶|Playbook|-0\.0529/i);

    // When complianceDelta is null (no baseline), abBeforeComplianceRate must be omitted
    const piFastPath = snapshot.playbooks
      .find((p) => p.id === 'small-task-fast-path')!
      .agents.find((a) => a.sourceId === 'pi')!;
    expect(piFastPath.abComplianceRate).toBe(0.6);
    expect(piFastPath.abBeforeComplianceRate).toBeUndefined();
    expect('abBeforeComplianceRate' in piFastPath).toBe(false);
    expect(piFastPath.abRecommendation).not.toMatch(/S\s*桶|M\/L|Playbook/i);

    const parallelPbCases = snapshot.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .cases!;
    expect(parallelPbCases).toHaveLength(2);
    expect(parallelPbCases[0]?.estimatedSavedLabel).toBe('预计可省 18.0s');
    expect(parallelPbCases[1]?.estimatedSavedLabel).toBeUndefined();

    const smallCodex = snapshot.playbooks
      .find((p) => p.id === 'small-task-fast-path')!
      .agents.find((a) => a.sourceId === 'codex')!;
    expect(smallCodex.abStatus).toBe('untracked');

    // rollback_recommended (netBenefitScore < -0.05) must NOT generate ab_rollback_recommended warning insights
    const warnings = snapshot.insights.filter((i) => i.severity === 'warning');
    expect(warnings.some((w) => w.kind === 'ab_rollback_recommended')).toBe(false);
    expect(warnings.some((w) => w.agent === 'claude-code' && w.playbookId === 'disjoint-parallel-subagents')).toBe(false);
    expect(warnings.some((w) => w.agent === 'workbuddy')).toBe(false);

    // Zero internal jargon across all user-facing copy fields in playbooks & insights
    const userFacingTexts = [
      ...snapshot.playbooks.flatMap((pb) => [
        pb.title,
        pb.subtitle,
        pb.mechanism,
        pb.evidenceSummary,
        pb.painPointHeadline ?? '',
        pb.whyRecommended ?? '',
        ...pb.agents.flatMap((ag) => [
          ag.recommendReason ?? '',
          ag.abEvidenceSummary ?? '',
          ag.abRecommendation ?? '',
        ]),
      ]),
      ...snapshot.insights.flatMap((ins) => [ins.title, ins.summary]),
    ];
    for (const text of userFacingTexts) {
      expect(text).not.toMatch(/S\s*桶|S\s*规模|M\/L|Playbook|-0\.0529/i);
    }

    const codexLowCompliance = warnings.find(
      (w) => w.agent === 'codex' && w.playbookId === 'disjoint-parallel-subagents',
    );
    expect(codexLowCompliance?.kind).toBe('ab_low_compliance');

    const piGuardAlreadyEnabled = warnings.find(
      (w) => w.agent === 'pi' && w.playbookId === 'small-task-fast-path',
    );
    expect(piGuardAlreadyEnabled).toBeDefined();
    expect(piGuardAlreadyEnabled?.actionType).toBe('rollback_playbook');
    expect(piGuardAlreadyEnabled?.actionLabel).toBe('一键撤回');

    // Now test tighten_small_task_floor on an active playbook when small-task-fast-path is NOT enabled on disk
    enabledMap.set('claude-code', ['disjoint-parallel-subagents']);
    playbookEvaluations[3] = {
      ...playbookEvaluations[3]!,
      playbookId: 'disjoint-parallel-subagents',
      verdict: 'tighten_small_task_floor',
    };
    const snapshot2 = await service.refresh();
    const claudeTighten = snapshot2.insights.find(
      (w) =>
        w.agent === 'claude-code' &&
        w.kind === 'ab_tighten_small_task_floor',
    );
    expect(claudeTighten).toBeDefined();
    expect(claudeTighten?.playbookId).toBe('disjoint-parallel-subagents');
    expect(claudeTighten?.actionType).toBe('enable_small_task_guard');
    expect(claudeTighten?.actionLabel).toBe('开启小活护栏');

    // Disabling disjoint-parallel-subagents on disk immediately removes the warning on syncLocalPlaybookStates()
    enabledMap.set('claude-code', []);
    const afterToggle = service.syncLocalPlaybookStates();
    expect(afterToggle.insights.some((w) => w.agent === 'claude-code')).toBe(false);
  });

  it('9. SmartFlowBackgroundSyncer.scheduleDebouncedSync coalesces rapid calls and runOrWait awaits in-flight sync', async () => {
    vi.useFakeTimers();
    try {
      let runnerCalls = 0;
      let resolveSync: ((value: string) => void) | undefined;
      const syncer = new SmartFlowBackgroundSyncer({
        runner: async (args) => {
          runnerCalls += 1;
          if (args[0] === 'sync') {
            return await new Promise<string>((resolve) => {
              resolveSync = resolve;
            });
          }
          return JSON.stringify({ discovered: { trap: 0 } });
        },
      });

      // Rapid debounced calls coalesce into a single execution
      syncer.scheduleDebouncedSync(1_000);
      syncer.scheduleDebouncedSync(1_000);
      syncer.scheduleDebouncedSync(1_000);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(runnerCalls).toBe(1);
      resolveSync!(
        JSON.stringify({
          totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
          byAgent: [],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      // Concurrent runOnce() resolves immediately to undefined; runOrWait() awaits the in-flight promise
      const p1 = syncer.runOnce();
      const overlapped = await syncer.runOnce();
      expect(overlapped).toBeUndefined();
      const p2 = syncer.runOrWait();
      expect(runnerCalls).toBe(2);

      resolveSync!(
        JSON.stringify({
          totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
          byAgent: [],
        }),
      );
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(r2);
      expect(r1).toBeDefined();
      expect(runnerCalls).toBe(2);

      // stop() cancels any pending debounce timer
      syncer.scheduleDebouncedSync(1_000);
      syncer.stop();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runnerCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('10. harness-workshop adapter has zero reverse import from src/app', async () => {
    const adapterSource = await readFile(
      path.resolve(process.cwd(), 'src/adapters/smartflow/harness-workshop.ts'),
      'utf8',
    );
    expect(adapterSource).not.toMatch(/from\s+['"][^'"]*app\/harness-pack/u);
    expect(adapterSource).not.toMatch(/from\s+['"]\.\.\/\.\.\/app\//u);
    expect(adapterSource).toContain("from '../../domain/harness-playbooks.js'");
    expect(adapterSource).toContain("from '../../domain/fence-codec.js'");
  });

  it('11. promoteHarnessPackToTop + SourceRegistry promote_harness_pack_top + IPC roundtrip + rulePinnedToTop', async () => {
    const home = await makeTempDir('vigil-promote-top-');
    const codexPath = defaultHarnessPackTargetPath('codex', { homeDir: home });
    const userRules = '# Codex User Rules\n\n- Keep PRs small.\n';
    await mkdir(path.dirname(codexPath), { recursive: true });
    await writeFile(codexPath, userRules, 'utf8');

    // Before install: promoteHarnessPackToTop returns installed=false, changed=false
    const notInstalled = await promoteHarnessPackToTop({ sourceId: 'codex', homeDir: home });
    expect(notInstalled.installed).toBe(false);
    expect(notInstalled.changed).toBe(false);
    expect(isHarnessPackPinnedToTopSync(codexPath)).toBe(false);

    const recorded: HarnessAdoptionRecordInput[] = [];
    const registry = createTestRegistry(home, {
      adoptionRecorder: {
        record(input) {
          recorded.push(input);
        },
      },
    });

    // Uninstalled via SourceRegistry -> ok: false
    const failRes = await registry.applyControl({
      sourceId: 'codex',
      op: 'promote_harness_pack_top',
    });
    expect(failRes.ok).toBe(false);

    // Enable disjoint-parallel-subagents -> appended to bottom, so pinned=false
    await registry.applyControl({
      sourceId: 'codex',
      op: 'set_harness_playbook',
      playbookId: 'disjoint-parallel-subagents',
      enabled: true,
    });
    expect(isHarnessPackPinnedToTopSync(codexPath)).toBe(false);

    // Wire HarnessWorkshopService with injectable resolvers + low_compliance insight
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();
    const broadcasts: HarnessWorkshopSnapshot[] = [];

    const service = new HarnessWorkshopService({
      dbPath,
      resolvePlaybooksForSource: (sourceId) => registry.getInstalledHarnessPlaybooks(sourceId),
      resolveRulePinnedToTopForSource: (sourceId) =>
        isHarnessPackPinnedToTopSync(defaultHarnessPackTargetPath(sourceId, { homeDir: home })),
      onUpdate: (snapshot) => broadcasts.push(snapshot),
      auditRunner: async () => ({
        durationMs: 5,
        days: 30,
        sinceMs: 0,
        minSamples: 5,
        scannedSessions: 5,
        totalEpisodes: 5,
        readOnlyEpisodes: 0,
        mutatingEpisodes: 5,
        scaleCounts: { S: 0, M: 5, L: 0 },
        report: { minSamples: 5, matrix: [], internalComparisons: [], insights: [] },
        topParallelizableEpisodes: [],
        topUnplannedReworkEpisodes: [],
        topSmallTaskOverheadEpisodes: [],
        topUnverifiedMutationEpisodes: [],
        abReport: {
          minSamples: 5,
          trackedAgents: 1,
          activeAgents: 1,
          events: [],
          evaluations: [],
          playbookEvaluations: [
            {
              agent: 'codex',
              playbookId: 'disjoint-parallel-subagents',
              isActive: true,
              adoptedAt: 1000,
              disabledAt: null,
              status: 'evaluated',
              verdict: 'low_compliance',
              minSamples: 5,
              afterSampleCount: 5,
              beforeSampleCount: 5,
              complianceRate: 0.1,
              complianceDelta: -0.1,
              netBenefitScore: 0,
              warnings: [],
              recommendation: '建议置顶',
            },
          ],
        },
      }),
    });

    const snapBeforePromote = await service.refresh();
    const codexBefore = snapBeforePromote.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'codex')!;
    const piDisabled = snapBeforePromote.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'pi')!;
    expect(codexBefore.enabled).toBe(true);
    expect(codexBefore.rulePinnedToTop).toBe(false);
    expect(piDisabled.enabled).toBe(false);
    expect(piDisabled.rulePinnedToTop).toBeUndefined();
    expect('rulePinnedToTop' in piDisabled).toBe(false);

    const lowComplianceInsight = snapBeforePromote.insights.find(
      (i) => i.kind === 'ab_low_compliance' && i.agent === 'codex',
    );
    expect(lowComplianceInsight?.summary).toContain('一键置顶规则提高权重');

    // Promote via UnixSocketServer IPC source_control
    const socketPath = path.join(home, 'pulse.sock');
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onSourceControl: async (control) => {
        const res = await registry.applyControl(control);
        if (res.ok && control.op === 'promote_harness_pack_top') {
          service.syncLocalPlaybookStates();
        }
        return res;
      },
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const msgs: IpcServerMessage[] = [];
    client.onMessage((m) => msgs.push(m));
    try {
      await client.connect();
      client.send({
        type: 'source_control',
        control: { sourceId: 'codex', op: 'promote_harness_pack_top' },
      });

      const deadline = Date.now() + 3000;
      let ack: Extract<IpcServerMessage, { type: 'ack' }> | undefined;
      let sourceUpdate: Extract<IpcServerMessage, { type: 'agent_sources_update' }> | undefined;
      while (Date.now() < deadline) {
        ack = msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'source_control',
        );
        sourceUpdate = msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'agent_sources_update' }> =>
            m.type === 'agent_sources_update' &&
            m.lastResult?.sourceId === 'codex' &&
            m.lastResult?.op === 'promote_harness_pack_top',
        );
        if (ack !== undefined && sourceUpdate !== undefined) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(ack?.ok).toBe(true);
      expect(ack?.detail).toContain('置顶至规则文件顶部');
      expect(sourceUpdate?.lastResult?.ok).toBe(true);
      expect(sourceUpdate?.lastResult?.message).toContain('置顶至规则文件顶部');
      expect(isHarnessPackPinnedToTopSync(codexPath)).toBe(true);
      const promotedContent = await readFile(codexPath, 'utf8');
      expect(promotedContent.startsWith('<!-- vigil-managed:start')).toBe(true);
      expect(promotedContent).toContain(userRules.trim());

      // Recorded adoption with note: 'promoted_to_top'
      expect(recorded.at(-1)).toEqual({
        agent: 'codex',
        packVersion: 'v2:disjoint-parallel-subagents',
        action: 'enabled',
        targetPath: '~/.codex/AGENTS.md',
        note: 'promoted_to_top',
      });

      // HarnessWorkshopService synced rulePinnedToTop=true and broadcast update
      const lastSnap = broadcasts.at(-1)!;
      const codexAfter = lastSnap.playbooks
        .find((p) => p.id === 'disjoint-parallel-subagents')!
        .agents.find((a) => a.sourceId === 'codex')!;
      expect(codexAfter.rulePinnedToTop).toBe(true);

      // Second promote is idempotent (ok: true, no duplicate adoption record)
      const countBefore = recorded.length;
      const secondRes = await registry.applyControl({
        sourceId: 'codex',
        op: 'promote_harness_pack_top',
      });
      expect(secondRes.ok).toBe(true);
      expect(secondRes.message).toContain('已在规则文件顶部');
      expect(recorded.length).toBe(countBefore);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it('12. suppresses re-recommendation after dismissing/disabling a recommended playbook across sync and refresh', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const registry = createTestRegistry(home);
    await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_harness_playbook',
      playbookId: 'disjoint-parallel-subagents',
      enabled: true,
    });
    await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_harness_playbook',
      playbookId: 'small-task-fast-path',
      enabled: true,
    });

    const service = new HarnessWorkshopService({
      dbPath,
      minSamples: 5,
      resolvePlaybooksForSource: (sourceId) => registry.getInstalledHarnessPlaybooks(sourceId),
      auditRunner: async () => ({
        durationMs: 8,
        days: 30,
        sinceMs: 0,
        minSamples: 5,
        scannedSessions: 6,
        totalEpisodes: 6,
        readOnlyEpisodes: 0,
        mutatingEpisodes: 6,
        scaleCounts: { S: 0, M: 6, L: 0 },
        report: {
          minSamples: 5,
          matrix: [
            {
              agent: 'claude',
              scale: 'M',
              metrics: {
                sampleCount: 6,
                planUsageRate: 0,
                subagentUsageRate: 0,
                parallelizableRate: 0.5,
                medianSpeedupOnParallelizable: 1.5,
                reworkRate: 0.5,
                correctionRate: 0,
                compactionRate: 0,
                medianDurationPerFileMs: 1_000,
                medianTokensPerFile: 500,
                verifiedPassRate: 1,
              },
            },
          ],
          internalComparisons: [],
          insights: [],
        },
        topParallelizableEpisodes: [],
        topUnplannedReworkEpisodes: [],
        topSmallTaskOverheadEpisodes: [],
        topUnverifiedMutationEpisodes: [],
      }),
    });

    const initialSnap = await service.refresh();
    const claudeInitial = initialSnap.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'claude-code')!;
    expect(claudeInitial.enabled).toBe(true);
    expect(claudeInitial.recommended).toBe(true);
    expect(initialSnap.recommendationCount).toBe(0);

    // Disable/rollback the playbook on disk -> syncLocalPlaybookStates must strip recommended immediately
    await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_harness_playbook',
      playbookId: 'disjoint-parallel-subagents',
      enabled: false,
    });
    const syncedSnap = service.syncLocalPlaybookStates();
    const claudeSynced = syncedSnap.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'claude-code')!;
    expect(claudeSynced.enabled).toBe(false);
    expect(claudeSynced.recommended).toBeUndefined();
    expect('recommended' in claudeSynced).toBe(false);
    expect('recommendReason' in claudeSynced).toBe(false);
    expect(syncedSnap.recommendationCount).toBe(0);

    // Subsequent refresh() must keep recommendation suppressed
    const refreshedSnap = await service.refresh();
    const claudeRefreshed = refreshedSnap.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'claude-code')!;
    expect(claudeRefreshed.enabled).toBe(false);
    expect(claudeRefreshed.recommended).toBeUndefined();
    expect('recommended' in claudeRefreshed).toBe(false);
    expect(refreshedSnap.recommendationCount).toBe(0);
  });

  it('13. never marks rollback_recommended playbooks as recommended even when disabled', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const makeAuditWithMatrix = (
      abReport: AuditHarnessEfficacyResult['abReport'],
    ): AuditHarnessEfficacyResult => ({
      durationMs: 6,
      days: 30,
      sinceMs: 0,
      minSamples: 5,
      scannedSessions: 6,
      totalEpisodes: 6,
      readOnlyEpisodes: 0,
      mutatingEpisodes: 6,
      scaleCounts: { S: 0, M: 6, L: 0 },
      report: {
        minSamples: 5,
        matrix: [
          {
            agent: 'codex',
            scale: 'M',
            metrics: {
              sampleCount: 6,
              planUsageRate: 0,
              subagentUsageRate: 0,
              parallelizableRate: 0.5,
              medianSpeedupOnParallelizable: 1.5,
              reworkRate: 0.6,
              correctionRate: 0,
              compactionRate: 0,
              medianDurationPerFileMs: 1_000,
              medianTokensPerFile: 500,
              verifiedPassRate: 1,
            },
          },
        ],
        internalComparisons: [],
        insights: [],
      },
      topParallelizableEpisodes: [],
      topUnplannedReworkEpisodes: [],
      topSmallTaskOverheadEpisodes: [],
      topUnverifiedMutationEpisodes: [],
      abReport,
    });

    const service = new HarnessWorkshopService({
      dbPath,
      minSamples: 5,
      resolvePlaybooksForSource: () => [],
      auditRunner: async () =>
        makeAuditWithMatrix({
          minSamples: 5,
          trackedAgents: 1,
          activeAgents: 0,
          events: [],
          evaluations: [],
          playbookEvaluations: [
            {
              agent: 'codex',
              playbookId: 'disjoint-parallel-subagents',
              isActive: false,
              adoptedAt: 1000,
              disabledAt: 2000,
              status: 'evaluated',
              verdict: 'rollback_recommended',
              minSamples: 5,
              afterSampleCount: 5,
              beforeSampleCount: 5,
              complianceRate: 0.7,
              complianceDelta: 0.3,
              netBenefitScore: -0.3,
              warnings: ['开启后返工率上升'],
              recommendation: '建议保持关闭',
            },
          ],
        }),
    });

    const snap = await service.refresh();
    const codexParallel = snap.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'codex')!;
    expect(codexParallel.enabled).toBe(false);
    expect(codexParallel.abVerdict).toBe('rollback_recommended');
    expect(codexParallel.recommended).toBeUndefined();
    expect('recommended' in codexParallel).toBe(false);
    expect('recommendReason' in codexParallel).toBe(false);
    expect(snap.recommendationCount).toBe(0);

    // Legacy evaluation fallback also suppresses recommendation on rollback_recommended
    const legacyService = new HarnessWorkshopService({
      dbPath,
      minSamples: 5,
      resolvePlaybooksForSource: () => [],
      auditRunner: async () =>
        makeAuditWithMatrix({
          minSamples: 5,
          trackedAgents: 1,
          activeAgents: 0,
          events: [],
          evaluations: [
            {
              agent: 'codex',
              isActive: false,
              adoptedAt: 1000,
              disabledAt: 2000,
              status: 'evaluated',
              verdict: 'rollback_recommended',
              minSamples: 5,
              compliance: {
                totalCheckedEpisodes: 5,
                planComplianceRate: 0.7,
                subagentComplianceRate: 0,
                combinedComplianceRate: 0.7,
              },
              mlDelta: {
                before: {
                  sampleCount: 5,
                  planUsageRate: 0,
                  subagentUsageRate: 0,
                  parallelizableRate: 0,
                  medianSpeedupOnParallelizable: null,
                  reworkRate: 0.2,
                  correctionRate: 0,
                  compactionRate: 0,
                  medianDurationPerFileMs: 1_000,
                  medianTokensPerFile: 500,
                  verifiedPassRate: 1,
                },
                after: {
                  sampleCount: 5,
                  planUsageRate: 0.7,
                  subagentUsageRate: 0,
                  parallelizableRate: 0,
                  medianSpeedupOnParallelizable: null,
                  reworkRate: 0.6,
                  correctionRate: 0,
                  compactionRate: 0,
                  medianDurationPerFileMs: 1_500,
                  medianTokensPerFile: 700,
                  verifiedPassRate: 0.8,
                },
                reworkDelta: 0.4,
                correctionDelta: 0,
                medianDurationDeltaRatio: 0.5,
                medianTokensDeltaRatio: 0.4,
              },
              scaleDeltas: {
                S: {
                  beforeSampleCount: 0,
                  afterSampleCount: 0,
                  medianDurationDeltaRatio: null,
                  reworkDelta: null,
                },
                M: {
                  beforeSampleCount: 5,
                  afterSampleCount: 5,
                  medianDurationDeltaRatio: 0.5,
                  reworkDelta: 0.4,
                },
                L: {
                  beforeSampleCount: 0,
                  afterSampleCount: 0,
                  medianDurationDeltaRatio: null,
                  reworkDelta: null,
                },
              },
              netBenefitScore: -0.3,
              warnings: ['开启后返工率上升'],
              recommendation: '建议保持关闭',
            },
          ],
          playbookEvaluations: [],
        }),
    });

    const legacySnap = await legacyService.refresh();
    const legacyCodex = legacySnap.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'codex')!;
    expect(legacyCodex.abVerdict).toBe('rollback_recommended');
    expect(legacyCodex.recommended).toBeUndefined();
    expect(legacySnap.recommendationCount).toBe(0);
  });

  it('14. persists dismissedStatePath across service restarts and restores recommendations after clearPlaybookDismissed', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const dismissedStatePath = path.join(home, '.smartflow', 'dismissed.json');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const auditRunner = async (): Promise<AuditHarnessEfficacyResult> => ({
      durationMs: 5,
      days: 30,
      sinceMs: 0,
      minSamples: 5,
      scannedSessions: 6,
      totalEpisodes: 6,
      readOnlyEpisodes: 0,
      mutatingEpisodes: 6,
      scaleCounts: { S: 0, M: 6, L: 0 },
      report: {
        minSamples: 5,
        matrix: [
          {
            agent: 'codex',
            scale: 'M',
            metrics: {
              sampleCount: 6,
              planUsageRate: 0,
              subagentUsageRate: 0,
              parallelizableRate: 0.5,
              medianSpeedupOnParallelizable: 1.5,
              reworkRate: 0.5,
              correctionRate: 0,
              compactionRate: 0,
              medianDurationPerFileMs: 1_000,
              medianTokensPerFile: 500,
              verifiedPassRate: 1,
            },
          },
        ],
        internalComparisons: [],
        insights: [],
      },
      topParallelizableEpisodes: [],
      topUnplannedReworkEpisodes: [],
      topSmallTaskOverheadEpisodes: [],
      topUnverifiedMutationEpisodes: [],
    });

    const service1 = new HarnessWorkshopService({
      dbPath,
      dismissedStatePath,
      minSamples: 5,
      resolvePlaybooksForSource: () => [],
      auditRunner,
    });

    const beforeDismiss = await service1.refresh();
    expect(beforeDismiss.recommendationCount).toBe(1);
    expect(
      beforeDismiss.playbooks
        .find((p) => p.id === 'disjoint-parallel-subagents')!
        .agents.find((a) => a.sourceId === 'codex')?.recommended,
    ).toBe(true);

    service1.markPlaybookDismissed('codex', 'disjoint-parallel-subagents');
    expect(existsSync(dismissedStatePath)).toBe(true);
    const persistedJson = JSON.parse(await readFile(dismissedStatePath, 'utf8')) as {
      dismissed: string[];
    };
    expect(persistedJson.dismissed).toContain('codex::disjoint-parallel-subagents');

    const syncedAfterDismiss = service1.syncLocalPlaybookStates();
    expect(syncedAfterDismiss.recommendationCount).toBe(0);

    // Recreate service with the same dismissedStatePath -> dismissed record persists
    const service2 = new HarnessWorkshopService({
      dbPath,
      dismissedStatePath,
      minSamples: 5,
      resolvePlaybooksForSource: () => [],
      auditRunner,
    });
    const afterRestart = await service2.refresh();
    const codexRestarted = afterRestart.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'codex')!;
    expect(codexRestarted.recommended).toBeUndefined();
    expect(afterRestart.recommendationCount).toBe(0);

    // Clearing dismissal restores recommendation on next refresh
    service2.clearPlaybookDismissed('codex', 'disjoint-parallel-subagents');
    const afterClear = await service2.refresh();
    const codexCleared = afterClear.playbooks
      .find((p) => p.id === 'disjoint-parallel-subagents')!
      .agents.find((a) => a.sourceId === 'codex')!;
    expect(codexCleared.recommended).toBe(true);
    expect(afterClear.recommendationCount).toBe(1);

    // Pack-level mark/clear works without playbookId
    service2.markPlaybookDismissed('codex');
    const afterPackDismiss = await service2.refresh();
    expect(afterPackDismiss.recommendationCount).toBe(0);
    service2.clearPlaybookDismissed('codex');
    const afterPackClear = await service2.refresh();
    expect(afterPackClear.recommendationCount).toBe(1);
  });

  it('15. detects outside-fence custom rules, suppresses duplicate recommendations, and updates on syncLocalPlaybookStates', async () => {
    const home = await makeTempDir('vigil-custom-dedup-');
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const store = new SqliteTraceStore(dbPath);
    store.close();

    const agyAgentsPath = defaultHarnessPackTargetPath('antigravity', { homeDir: home });
    await mkdir(path.dirname(agyAgentsPath), { recursive: true });
    await writeFile(
      agyAgentsPath,
      [
        '# My Rules',
        '',
        '- **小活直改**：1~2 个文件确定性小改直接原地完成，不建清单、不派子任务。',
        '',
      ].join('\n'),
      'utf8',
    );

    // Codex has only a vigil-managed fence (no outside-fence custom rule)
    const codexAgentsPath = defaultHarnessPackTargetPath('codex', { homeDir: home });
    await mkdir(path.dirname(codexAgentsPath), { recursive: true });
    await writeFile(
      codexAgentsPath,
      '<!-- vigil-managed:start v=2 playbooks=disjoint-parallel-subagents -->\n- **子任务分工**：多模块独立改动用 `spawn_agent` 并行派发。\n<!-- vigil-managed:end -->\n',
      'utf8',
    );

    const service = new HarnessWorkshopService({
      dbPath,
      homeDir: home,
      minSamples: 5,
      auditRunner: async () => ({
        durationMs: 5,
        days: 30,
        sinceMs: 0,
        minSamples: 5,
        scannedSessions: 12,
        totalEpisodes: 12,
        readOnlyEpisodes: 0,
        mutatingEpisodes: 12,
        scaleCounts: { S: 12, M: 0, L: 0 },
        report: {
          minSamples: 5,
          matrix: [
            {
              agent: 'antigravity',
              scale: 'S',
              metrics: {
                sampleCount: 6,
                planUsageRate: 0.4,
                subagentUsageRate: 0,
                parallelizableRate: 0,
                medianSpeedupOnParallelizable: null,
                reworkRate: 0,
                correctionRate: 0,
                compactionRate: 0,
                medianDurationPerFileMs: 1_000,
                medianTokensPerFile: 500,
                verifiedPassRate: 1,
              },
            },
            {
              agent: 'codex',
              scale: 'S',
              metrics: {
                sampleCount: 6,
                planUsageRate: 0.4,
                subagentUsageRate: 0,
                parallelizableRate: 0,
                medianSpeedupOnParallelizable: null,
                reworkRate: 0,
                correctionRate: 0,
                compactionRate: 0,
                medianDurationPerFileMs: 1_000,
                medianTokensPerFile: 500,
                verifiedPassRate: 1,
              },
            },
          ],
          internalComparisons: [],
          insights: [],
        },
        topParallelizableEpisodes: [],
        topUnplannedReworkEpisodes: [],
        topSmallTaskOverheadEpisodes: [],
        topUnverifiedMutationEpisodes: [],
      }),
    });

    const snap = await service.refresh();
    const smallPb = snap.playbooks.find((p) => p.id === 'small-task-fast-path')!;
    const agySmall = smallPb.agents.find((a) => a.sourceId === 'antigravity')!;
    const codexSmall = smallPb.agents.find((a) => a.sourceId === 'codex')!;

    expect(agySmall.enabled).toBe(false);
    expect(agySmall.customRuleDetected).toBe(true);
    expect(agySmall.customRuleExcerpt).toContain('小活直改');
    expect(agySmall.recommended).toBeUndefined();
    expect(agySmall.recommendReason).toBeUndefined();

    // Codex did not write custom rule outside fence -> still recommended
    expect(codexSmall.customRuleDetected).toBeUndefined();
    expect(codexSmall.recommended).toBe(true);
    expect(snap.recommendationCount).toBe(1);

    // User adds custom rule to codex AGENTS.md -> syncLocalPlaybookStates immediately suppresses recommendation
    await writeFile(
      codexAgentsPath,
      [
        '<!-- vigil-managed:start v=2 playbooks=disjoint-parallel-subagents -->',
        '- **子任务分工**：多模块独立改动用 `spawn_agent` 并行派发。',
        '<!-- vigil-managed:end -->',
        '',
        '- 简单改动直接原地处理，不派子任务。',
        '',
      ].join('\n'),
      'utf8',
    );
    const synced = service.syncLocalPlaybookStates();
    const codexSmallAfter = synced.playbooks
      .find((p) => p.id === 'small-task-fast-path')!
      .agents.find((a) => a.sourceId === 'codex')!;
    expect(codexSmallAfter.customRuleDetected).toBe(true);
    expect(codexSmallAfter.recommended).toBeUndefined();
    expect(codexSmallAfter.recommendReason).toBeUndefined();
    expect(synced.recommendationCount).toBe(0);
  });

  it('16. silently migrates legacy checklist-anchoring fences once per service instance inside injected homeDir and fails open on I/O errors', async () => {
    const home = await makeTempDir('vigil-silent-migrate-');
    const dbPath = path.join(home, '.smartflow', 'missing.db');

    const codexPath = defaultHarnessPackTargetPath('codex', { homeDir: home });
    const piPath = defaultHarnessPackTargetPath('pi', { homeDir: home });
    const agyPath = defaultHarnessPackTargetPath('antigravity', { homeDir: home });

    await mkdir(path.dirname(codexPath), { recursive: true });
    await mkdir(path.dirname(piPath), { recursive: true });
    await mkdir(path.dirname(agyPath), { recursive: true });

    const userHeader = '# User Rules\n\n- Exact user line.\n\n';
    const userFooter = '\n- Tail line untouched.\n';
    await writeFile(
      codexPath,
      `${userHeader}<!-- vigil-managed:start v=2 playbooks=checklist-anchoring,small-task-fast-path -->\n## Vigil 效率约定\n\n- **小活直改**：1~2 文件直接原地完成。\n- **阶段清单**：≥3 步建清单。\n<!-- vigil-managed:end -->${userFooter}`,
      'utf8',
    );
    await writeFile(
      piPath,
      `${userHeader}<!-- vigil-managed:start v=2 playbooks=checklist-anchoring -->\n## Vigil 效率约定\n\n- **阶段清单**：≥3 步建清单。\n<!-- vigil-managed:end -->\n`,
      'utf8',
    );
    // Simulate I/O error on agyPath by making it a directory -> must fail-open without throwing
    await mkdir(agyPath, { recursive: true });

    const logs: string[] = [];
    const service = new HarnessWorkshopService({
      dbPath,
      homeDir: home,
      onLog: (msg) => logs.push(msg),
    });

    const snap = await service.refresh();
    expect(snap.status).toBe('ready');
    expect(logs.some((l) => l.includes('静默清理旧版清单规则失败'))).toBe(true);

    // Codex fence stripped checklist-anchoring while preserving small-task-fast-path & exact user text
    const nextCodex = await readFile(codexPath, 'utf8');
    expect(nextCodex).toContain('playbooks=small-task-fast-path -->');
    expect(nextCodex).not.toContain('checklist-anchoring');
    expect(nextCodex).not.toContain('阶段清单');
    expect(nextCodex).toContain('小活直改');
    expect(nextCodex.startsWith(userHeader)).toBe(true);
    expect(nextCodex.endsWith(userFooter)).toBe(true);

    // Pi fence only had checklist-anchoring -> entire managed fence removed cleanly
    const nextPi = await readFile(piPath, 'utf8');
    expect(nextPi).toBe('# User Rules\n\n- Exact user line.\n');
    expect(nextPi).not.toContain('vigil-managed');

    // Legacy migration only runs once per instance: re-writing checklist-anchoring won't trigger a second migration on sync/refresh
    await writeFile(
      piPath,
      '<!-- vigil-managed:start v=2 playbooks=checklist-anchoring -->\n- **阶段清单**：keep.\n<!-- vigil-managed:end -->\n',
      'utf8',
    );
    await service.refresh();
    expect(await readFile(piPath, 'utf8')).toContain('checklist-anchoring');

    // Backward-compatible disable via setHarnessPlaybookEnabled still cleanly removes legacy checklist-anchoring
    const disabled = await setHarnessPlaybookEnabled({
      sourceId: 'pi',
      playbookId: 'checklist-anchoring',
      enabled: false,
      targetPath: piPath,
    });
    expect(disabled.installed).toBe(false);
    expect(disabled.changed).toBe(true);
    expect(existsSync(piPath)).toBe(false);
  });
});
