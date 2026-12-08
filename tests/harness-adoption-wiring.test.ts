import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';
import { AuditHarnessEfficacy, emptyTokenAmount } from '@smartflow/core';
import { SqliteTraceStore } from '@smartflow/adapters';

import {
  SqliteHarnessAdoptionRecorder,
  normalizeSmartflowAgent,
  type HarnessAdoptionRecordInput,
  type HarnessAdoptionRecorderPort,
} from '../src/adapters/smartflow/harness-adoption-recorder.js';
import { SourceRegistry } from '../src/app/daemon/source-registry.js';
import {
  ALL_HARNESS_PLAYBOOK_IDS,
  HARNESS_PACK_VERSION,
  formatHarnessPackVersion,
  isHarnessPackInstalledSync,
} from '../src/app/harness-pack.js';

const tempDirs: string[] = [];
const originalSmartflowDbEnv = process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'];

async function makeTempDir(prefix = 'vigil-adoption-'): Promise<string> {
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

afterEach(async () => {
  if (originalSmartflowDbEnv === undefined) {
    delete process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'];
  } else {
    process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'] = originalSmartflowDbEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('harness-adoption wiring & SqliteHarnessAdoptionRecorder', () => {
  it('1 & 2. SourceRegistry records enabled on first install, disabled on first uninstall, and skips idempotent no-ops', async () => {
    const home = await makeTempDir();
    const recorded: HarnessAdoptionRecordInput[] = [];
    const registry = createTestRegistry(home, {
      adoptionRecorder: {
        record(input) {
          recorded.push(input);
        },
      },
    });

    const expectedEnabledVersion = formatHarnessPackVersion(ALL_HARNESS_PLAYBOOK_IDS);
    const expectedDisabledVersion = formatHarnessPackVersion([]);

    // First install -> changed=true -> records enabled
    const install1 = await registry.applyControl({ sourceId: 'pi', op: 'install_harness_pack' });
    expect(install1.ok).toBe(true);
    expect(recorded).toEqual([
      {
        agent: 'pi',
        packVersion: expectedEnabledVersion,
        action: 'enabled',
        targetPath: '~/.pi/agent/AGENTS.md',
        note: 'settings',
      },
    ]);

    // Repeat install -> changed=false -> does not duplicate record
    const install2 = await registry.applyControl({ sourceId: 'pi', op: 'install_harness_pack' });
    expect(install2.ok).toBe(true);
    expect(recorded).toHaveLength(1);

    // First uninstall -> changed=true -> records disabled
    const uninstall1 = await registry.applyControl({
      sourceId: 'pi',
      op: 'uninstall_harness_pack',
    });
    expect(uninstall1.ok).toBe(true);
    expect(recorded).toEqual([
      {
        agent: 'pi',
        packVersion: expectedEnabledVersion,
        action: 'enabled',
        targetPath: '~/.pi/agent/AGENTS.md',
        note: 'settings',
      },
      {
        agent: 'pi',
        packVersion: expectedDisabledVersion,
        action: 'disabled',
        targetPath: '~/.pi/agent/AGENTS.md',
        note: 'settings',
      },
    ]);

    // Repeat uninstall -> changed=false -> does not duplicate record
    const uninstall2 = await registry.applyControl({
      sourceId: 'pi',
      op: 'uninstall_harness_pack',
    });
    expect(uninstall2.ok).toBe(true);
    expect(recorded).toHaveLength(2);
  });

  it('3. Recorder exceptions do not fail install_harness_pack or uninstall_harness_pack', async () => {
    const home = await makeTempDir();
    const logs: string[] = [];
    const piAgentsPath = path.join(home, '.pi', 'agent', 'AGENTS.md');

    const registry = createTestRegistry(home, {
      adoptionRecorder: {
        record() {
          throw new Error('SQLITE_READONLY: simulated disk lock');
        },
      },
      onLog: (msg) => logs.push(msg),
    });

    const installRes = await registry.applyControl({ sourceId: 'pi', op: 'install_harness_pack' });
    expect(installRes.ok).toBe(true);
    expect(isHarnessPackInstalledSync(piAgentsPath)).toBe(true);
    expect(logs.some((l) => l.includes('SQLITE_READONLY'))).toBe(true);

    const uninstallRes = await registry.applyControl({
      sourceId: 'pi',
      op: 'uninstall_harness_pack',
    });
    expect(uninstallRes.ok).toBe(true);
    expect(isHarnessPackInstalledSync(piAgentsPath)).toBe(false);
    await expect(readFile(piAgentsPath, 'utf8')).rejects.toThrow();
    expect(logs).toHaveLength(2);
  });

  it('4. SqliteHarnessAdoptionRecorder normalizes agents, writes exact schema, and appends historical rows', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'nested', 'trace.db');
    const recorder = new SqliteHarnessAdoptionRecorder({ dbPath });

    expect(normalizeSmartflowAgent(' Claude-Code ')).toBe('claude');
    expect(normalizeSmartflowAgent('pi')).toBe('pi');
    expect(normalizeSmartflowAgent('antigravity')).toBe('antigravity');

    const t0 = 1_764_740_000_000;
    recorder.record({
      agent: 'claude-code',
      packVersion: 'v1',
      action: 'enabled',
      targetPath: '~/.claude/CLAUDE.md',
      adoptedAt: t0,
      note: 'settings',
    });
    recorder.record({
      agent: 'pi',
      packVersion: 'v1',
      action: 'enabled',
      targetPath: '~/.pi/agent/AGENTS.md',
      adoptedAt: t0 + 1000,
      note: 'cli',
    });
    recorder.record({
      agent: 'codex',
      packVersion: 'v1',
      action: 'enabled',
      targetPath: '~/.codex/AGENTS.md',
      adoptedAt: t0 + 2000,
      note: 'settings',
    });
    recorder.record({
      agent: 'workbuddy',
      packVersion: 'v1',
      action: 'enabled',
      targetPath: '~/.workbuddy/AGENTS.md',
      adoptedAt: t0 + 3000,
      note: 'settings',
    });
    recorder.record({
      agent: 'claude-code',
      packVersion: 'v1',
      action: 'disabled',
      targetPath: '~/.claude/CLAUDE.md',
      adoptedAt: t0 + 4000,
      note: 'settings',
    });

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT adoption_id, agent, pack_version, action, target_path, adopted_at, note
           FROM harness_adoptions
           ORDER BY adopted_at ASC`,
        )
        .all() as Array<{
        adoption_id: string;
        agent: string;
        pack_version: string;
        action: string;
        target_path: string | null;
        adopted_at: number;
        note: string | null;
      }>;

      expect(rows).toHaveLength(5);
      expect(new Set(rows.map((r) => r.adoption_id)).size).toBe(5);
      expect(rows[0]).toMatchObject({
        agent: 'claude',
        pack_version: 'v1',
        action: 'enabled',
        target_path: '~/.claude/CLAUDE.md',
        adopted_at: t0,
        note: 'settings',
      });
      expect(rows[0]?.adoption_id).toMatch(/^claude:enabled:1764740000000:[0-9a-f]{8}$/);
      expect(rows[1]).toMatchObject({
        agent: 'pi',
        pack_version: 'v1',
        action: 'enabled',
        target_path: '~/.pi/agent/AGENTS.md',
        adopted_at: t0 + 1000,
        note: 'cli',
      });
      expect(rows[2]).toMatchObject({
        agent: 'codex',
        pack_version: 'v1',
        action: 'enabled',
        target_path: '~/.codex/AGENTS.md',
        adopted_at: t0 + 2000,
        note: 'settings',
      });
      expect(rows[3]).toMatchObject({
        agent: 'workbuddy',
        pack_version: 'v1',
        action: 'enabled',
        target_path: '~/.workbuddy/AGENTS.md',
        adopted_at: t0 + 3000,
        note: 'settings',
      });
      expect(rows[4]).toMatchObject({
        agent: 'claude',
        pack_version: 'v1',
        action: 'disabled',
        target_path: '~/.claude/CLAUDE.md',
        adopted_at: t0 + 4000,
        note: 'settings',
      });
    } finally {
      db.close();
    }
  });

  it('respects AGENT_PULSE_SMARTFLOW_DB_PATH env override when dbPath option is omitted', async () => {
    const home = await makeTempDir();
    const envDbPath = path.join(home, 'env-smartflow', 'trace.db');
    process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'] = envDbPath;

    const recorder = new SqliteHarnessAdoptionRecorder();
    const registry = createTestRegistry(home, { adoptionRecorder: recorder });

    const res = await registry.applyControl({
      sourceId: 'claude-code',
      op: 'install_harness_pack',
    });
    expect(res.ok).toBe(true);

    const db = new DatabaseSync(envDbPath, { readOnly: true });
    try {
      const rows = db
        .prepare('SELECT agent, pack_version, action, target_path, note FROM harness_adoptions')
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          agent: 'claude',
          pack_version: formatHarnessPackVersion(ALL_HARNESS_PLAYBOOK_IDS),
          action: 'enabled',
          target_path: '~/.claude/CLAUDE.md',
          note: 'settings',
        },
      ]);
    } finally {
      db.close();
    }
  });

  it('5. end-to-end closed loop: SourceRegistry -> SqliteHarnessAdoptionRecorder -> SqliteTraceStore -> AuditHarnessEfficacy(--ab)', async () => {
    const home = await makeTempDir();
    const dbPath = path.join(home, 'smartflow', 'trace.db');
    const recorder = new SqliteHarnessAdoptionRecorder({ dbPath });
    const registry = createTestRegistry(home, { adoptionRecorder: recorder });

    // 1. Trigger harness pack installation for claude-code via SourceRegistry
    const installRes = await registry.applyControl({
      sourceId: 'claude-code',
      op: 'install_harness_pack',
    });
    expect(installRes.ok).toBe(true);

    // 2. Open same trace.db with SqliteTraceStore and inspect normalized adoption event
    const store = new SqliteTraceStore(dbPath);
    try {
      const agyInstallRes = await registry.applyControl({
        sourceId: 'antigravity',
        op: 'install_harness_pack',
      });
      expect(agyInstallRes.ok).toBe(true);
      const agyAdoptions = store.listHarnessAdoptions({ agent: 'antigravity' });
      expect(agyAdoptions).toHaveLength(1);
      expect(agyAdoptions[0]?.agent).toBe('antigravity');
      expect(agyAdoptions[0]?.action).toBe('enabled');
      expect(agyAdoptions[0]?.targetPath).toBe('~/.gemini/config/AGENTS.md');
      expect(agyAdoptions[0]?.packVersion).toBe(formatHarnessPackVersion(ALL_HARNESS_PLAYBOOK_IDS));

      const adoptions = store.listHarnessAdoptions({ agent: 'claude-code' });
      expect(adoptions).toHaveLength(1);
      const adoptedAt = adoptions[0]!.adoptedAt;
      expect(adoptions[0]?.agent).toBe('claude');
      expect(adoptions[0]?.action).toBe('enabled');
      expect(adoptions[0]?.packVersion).toBe(formatHarnessPackVersion(ALL_HARNESS_PLAYBOOK_IDS));
      expect(adoptions[0]?.packVersion.startsWith(`${HARNESS_PACK_VERSION}:`)).toBe(true);

      // 3. Seed 2 M-scale episodes BEFORE adoption (rework/unplanned) and 2 AFTER (planned, no rework)
      const seedEpisode = (
        id: string,
        ts: number,
        opts: { planned: boolean; rework: boolean; durationMs: number },
      ) => {
        const sid = `claude:${id}`;
        const uId = `${sid}:u0`;
        const aId = `${sid}:a1`;
        const invs = [
          ...(opts.planned
            ? [
                {
                  invocationId: `${sid}:plan`,
                  sessionId: sid,
                  turnId: aId,
                  seq: 0,
                  timestamp: ts + 50,
                  toolName: 'todowrite',
                  rawToolName: 'TodoWrite',
                  actionKind: 'other' as const,
                  isError: 0,
                  durationMs: 20,
                },
              ]
            : []),
          {
            invocationId: `${sid}:e1`,
            sessionId: sid,
            turnId: aId,
            seq: 1,
            timestamp: ts + 100,
            toolName: 'edit',
            rawToolName: 'Edit',
            actionKind: 'file_mutate' as const,
            primaryTarget: '/repo/src/a.ts',
            isError: 0,
            durationMs: Math.round(opts.durationMs / 3),
          },
          {
            invocationId: `${sid}:e2`,
            sessionId: sid,
            turnId: aId,
            seq: 2,
            timestamp: ts + 200,
            toolName: 'edit',
            rawToolName: 'Edit',
            actionKind: 'file_mutate' as const,
            primaryTarget: '/repo/src/b.ts',
            isError: 0,
            durationMs: Math.round(opts.durationMs / 3),
          },
          {
            invocationId: `${sid}:e3`,
            sessionId: sid,
            turnId: aId,
            seq: 3,
            timestamp: ts + 300,
            toolName: 'edit',
            rawToolName: 'Edit',
            actionKind: 'file_mutate' as const,
            primaryTarget: '/repo/src/c.ts',
            isError: 0,
            durationMs: Math.round(opts.durationMs / 3),
          },
          ...(opts.rework
            ? [
                {
                  invocationId: `${sid}:vfail`,
                  sessionId: sid,
                  turnId: aId,
                  seq: 4,
                  timestamp: ts + 400,
                  toolName: 'bash',
                  rawToolName: 'Bash',
                  actionKind: 'exec' as const,
                  rawCommand: 'npm test',
                  cmdSkeleton: 'npm test',
                  isError: 1,
                  durationMs: 300,
                },
                {
                  invocationId: `${sid}:e1fix`,
                  sessionId: sid,
                  turnId: aId,
                  seq: 5,
                  timestamp: ts + 500,
                  toolName: 'edit',
                  rawToolName: 'Edit',
                  actionKind: 'file_mutate' as const,
                  primaryTarget: '/repo/src/a.ts',
                  isError: 0,
                  durationMs: 200,
                },
              ]
            : []),
        ];

        store.commitFileBatch(
          {
            filePath: `/tmp/${id}.jsonl`,
            agent: 'claude',
            fileSize: 100,
            mtimeMs: ts,
            byteOffset: 100,
            lastSyncedAt: ts,
          },
          {
            session: {
              sessionId: sid,
              agent: 'claude',
              filePath: `/tmp/${id}.jsonl`,
              cwd: '/repo',
              projectKey: 'demo',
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
                textContent: 'Implement module updates across a/b/c',
                tokens: emptyTokenAmount(),
              },
              {
                turnId: aId,
                sessionId: sid,
                seq: 1,
                role: 'assistant',
                timestamp: ts + opts.durationMs,
                tokens: emptyTokenAmount(),
              },
            ],
            invocations: invs,
            pendingResults: [],
            newByteOffset: 100,
          },
        );
      };

      seedEpisode('before-1', adoptedAt - 120_000, { planned: false, rework: true, durationMs: 30_000 });
      seedEpisode('before-2', adoptedAt - 60_000, { planned: false, rework: true, durationMs: 30_000 });
      seedEpisode('after-1', adoptedAt + 10_000, { planned: true, rework: false, durationMs: 12_000 });
      seedEpisode('after-2', adoptedAt + 60_000, { planned: true, rework: false, durationMs: 12_000 });

      const audit = new AuditHarnessEfficacy(store).execute({
        days: null,
        agent: 'claude',
        minSamples: 2,
        includeAb: true,
        now: adoptedAt + 120_000,
      });

      expect(audit.abReport).toBeDefined();
      expect(audit.abReport?.trackedAgents).toBe(1);
      expect(audit.abReport?.activeAgents).toBe(1);
      const evaluation = audit.abReport?.evaluations[0];
      expect(evaluation).toBeDefined();
      expect(evaluation?.agent).toBe('claude');
      expect(evaluation?.isActive).toBe(true);
      expect(evaluation?.status).toBe('evaluated');
      expect(evaluation?.verdict).toBe('effective');
      expect(evaluation?.compliance.planComplianceRate).toBe(1);
      expect(evaluation?.mlDelta.before.sampleCount).toBe(2);
      expect(evaluation?.mlDelta.after.sampleCount).toBe(2);
      expect(evaluation?.netBenefitScore).toBeGreaterThan(0.4);
    } finally {
      store.close();
    }
  });
});
