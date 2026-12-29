import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import {
  listExecutableSkillsSync,
  listProjectExecutableSkillsSync,
} from '../../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { vigilProjectPolicyPath } from '../../src/adapters/managed-artifacts/paths.js';
import { SqliteAssetWorkbenchAdapter } from '../../src/adapters/smartflow/asset-workbench.js';
import { DistillPolicyStore } from '../../src/adapters/smartflow/distill-policy-store.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-skill-evo-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

class NoopIngestion implements LiveIngestionPort {
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    void onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episodeId}`,
      targetEpisodeId: request.episodeId,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

function createTraceDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      cwd TEXT,
      project_key TEXT,
      started_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL
    );
    CREATE TABLE tool_invocations (
      invocation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      raw_tool_name TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      raw_command TEXT,
      cmd_skeleton TEXT,
      primary_target TEXT,
      args_json TEXT,
      is_error INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER,
      error_fingerprint TEXT,
      error_snippet TEXT,
      duration_ms INTEGER
    );
    CREATE TABLE signals (
      signal_id TEXT PRIMARY KEY,
      signal_type TEXT NOT NULL,
      project_key TEXT,
      fingerprint TEXT NOT NULL,
      session_id TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      evidence_ids_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      llm_verdict_json TEXT,
      status TEXT NOT NULL DEFAULT 'raw'
    );
    CREATE TABLE assets (
      asset_id TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      scope TEXT NOT NULL,
      project_key TEXT,
      title TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      signal_fingerprint TEXT,
      target_paths_json TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      evidence_signal_ids TEXT NOT NULL DEFAULT '[]',
      violation_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      created_at INTEGER NOT NULL,
      adopted_at INTEGER,
      ai_review_json TEXT,
      ai_reviewed_at INTEGER,
      source_digest TEXT,
      final_content TEXT,
      dismiss_reason TEXT
    );
    CREATE TABLE policy_hits (
      hit_id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      agent TEXT NOT NULL,
      project_key TEXT,
      rule_id TEXT NOT NULL,
      rule_kind TEXT NOT NULL,
      decision TEXT NOT NULL,
      tool_name TEXT,
      target TEXT,
      asset_id TEXT
    );
  `);
  return db;
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('Skill Evolution Lifecycle & Deep L2 Workbench', () => {
  it('1. 深度 L2 挖掘与门禁演化闭环：去尾噪 + 同仓重叠归并 + fileScope + trap 融合 + 升格/撤回门禁 + 停用清理 + 绕过审计', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'vigil-app');
    await mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
    await mkdir(path.join(repoDir, '.claude'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const now = Date.now();

    const db = createTraceDb(dbPath);
    try {
      for (const sid of ['s1', 's2', 's3']) {
        db.prepare(
          'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(sid, 'claude-code', 'vigil-app', repoDir, now - 60_000, now - 1_000);
      }

      // file_mutate invocations in sessions -> should infer macos/** and src/**
      const insertMut = db.prepare(
        `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target)
         VALUES (?, ?, 't1', 1, ?, 'edit_file', 'edit_file', 'file_mutate', ?)`,
      );
      insertMut.run('mut-1', 's1', now - 40_000, path.join(repoDir, 'macos/Sources/PulseStore.swift'));
      insertMut.run('mut-2', 's2', now - 35_000, path.join(repoDir, 'macos/Sources/NotchView.swift'));
      insertMut.run('mut-3', 's3', now - 30_000, path.join(repoDir, 'src/domain/rules.ts'));
      // Noise path should be filtered out by inferWorkflowFileScope
      insertMut.run('mut-4', 's1', now - 28_000, path.join(repoDir, 'node_modules/pkg/index.js'));

      // Historical trap signal matching `swift test`
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES ('sig-trap-swift', 'trap', 'vigil-app', 'trap:swift_pkg', 's1', ?, 0.95, '[]', ?, 'promoted')`,
      ).run(
        now - 25_000,
        JSON.stringify({
          cmdPrefix: 'swift',
          act1: {
            rawCommand: 'cd macos && swift test',
            errorSnippet: 'error: could not find Package.swift in current directory',
          },
          act3: {
            rawCommand: 'cd macos && swift package resolve',
          },
        }),
      );

      // 3 overlapping workflow chains with `| tail -6` / `2>&1 | head -n 20` display pipe noise
      const insertWf = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'vigil-app', ?, ?, ?, 0.94, '[]', ?, 'raw')`,
      );

      const chain1 = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run check:purity', samples: ['npm run check:purity | tail -6'] },
          { step: 2, skeleton: 'npm run typecheck', samples: ['npm run typecheck 2>&1 | tail -n 10'] },
          { step: 3, skeleton: 'cd macos && swift test', samples: ['cd macos && swift test | head -n 20'] },
        ],
      });
      const chain2 = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
          { step: 2, skeleton: 'cd macos && swift test', samples: ['cd macos && swift test | tail -8'] },
          { step: 3, skeleton: 'mcak dev --no-restart', samples: ['mcak dev --no-restart'] },
        ],
      });
      const chain3 = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run check:purity', samples: ['npm run check:purity'] },
          { step: 2, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
        ],
      });

      insertWf.run('wf-1a', 'wf-chain-1', 's1', now - 20_000, chain1);
      insertWf.run('wf-1b', 'wf-chain-1', 's2', now - 19_000, chain1);
      insertWf.run('wf-2a', 'wf-chain-2', 's2', now - 18_000, chain2);
      insertWf.run('wf-2b', 'wf-chain-2', 's3', now - 17_000, chain2);
      insertWf.run('wf-3a', 'wf-chain-3', 's1', now - 16_000, chain3);
      insertWf.run('wf-3b', 'wf-chain-3', 's3', now - 15_000, chain3);
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ autoL2ScriptsEnabled: true });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    // Step 1: Mining merges 3 overlapping chains into 1, strips | tail, infers fileScopes, fuses trap
    const snap1 = workbench.getWorkbenchSnapshot({ nowMs: now });
    const wfCandidates = snap1.candidates.filter((c) => c.detectorId === 'workflow_skill');
    expect(wfCandidates).toHaveLength(1);

    const mergedCand = wfCandidates[0]!;
    expect(mergedCand.distinctSessionCount).toBe(3);
    expect(mergedCand.draftContent).not.toContain('tail -6');
    expect(mergedCand.draftContent).not.toContain('head -n 20');
    expect(mergedCand.draftContent).toContain('npm run check:purity');
    expect(mergedCand.draftContent).toContain('npm run typecheck');
    expect(mergedCand.draftContent).toContain('cd macos && swift test');
    expect(mergedCand.draftContent).toContain('mcak dev --no-restart');
    expect(mergedCand.draftContent).toContain('关联文件范围：');
    expect(mergedCand.draftContent).toContain('macos/**');
    expect(mergedCand.draftContent).toContain('src/**');
    expect(mergedCand.draftContent).toContain('could not find Package.swift');
    expect(mergedCand.draftContent).toContain('swift package resolve');
    expect(mergedCand.previewDiff).toContain('+ 关联范围：');
    expect(mergedCand.previewDiff).toContain('+ 历史排障：融合 1 条本仓真实踩坑');

    // Promote -> SKILL.md frontmatter receives file_scopes and delivery_gate: false
    const promoteRes = workbench.applyDecision({
      candidateId: mergedCand.id,
      action: 'promote',
      targetOptionId: 'vigil:skill:executable',
    });
    expect(promoteRes.ok).toBe(true);

    const installedSkills = listExecutableSkillsSync({ homeDir: home, vigilRoot });
    expect(installedSkills).toHaveLength(1);
    const skill = installedSkills[0]!;
    expect(skill.fileScopes).toEqual(['macos/**', 'src/**']);
    expect(skill.deliveryGateEnabled).toBe(false);
    expect(existsSync(path.join(repoDir, '.agents'))).toBe(false);
    expect(existsSync(path.join(repoDir, '.claude', 'skills', skill.skillName))).toBe(false);
    expect(
      listProjectExecutableSkillsSync(repoDir, { homeDir: home, vigilRoot }).map((s) => s.slug),
    ).toEqual([skill.slug]);

    // Step 5 (before escalating): simulate 2 skill_runtime bypass hits -> status violated + upgrade_to_l3
    const dbHits = new DatabaseSync(dbPath);
    try {
      const insertHit = dbHits.prepare(
        `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id)
         VALUES (?, ?, 'claude-code', ?, ?, 'skill_runtime', 'warn', 'bash', ?, ?)`,
      );
      insertHit.run('hit-bypass-1', now + 100, repoDir, `skill-bypass:${skill.slug}`, 'npm run typecheck', mergedCand.id);
      insertHit.run('hit-bypass-2', now + 200, repoDir, `skill-bypass:${skill.slug}`, 'cd macos && swift test', mergedCand.id);
    } finally {
      dbHits.close();
    }

    const bypassSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 500 });
    const activeBeforeEscalate = bypassSnap.observability?.activeRules.find(
      (r) => r.assetId === mergedCand.id,
    );
    expect(activeBeforeEscalate).toBeDefined();
    expect(activeBeforeEscalate?.skillSlug).toBe(skill.slug);
    expect(activeBeforeEscalate?.fileScopes).toEqual(['macos/**', 'src/**']);
    expect(activeBeforeEscalate?.deliveryGateEnabled).toBe(false);
    expect(activeBeforeEscalate?.deliveryGateEligible).toBe(true);
    expect(activeBeforeEscalate?.bypassCount).toBe(2);
    expect(activeBeforeEscalate?.status).toBe('violated');
    expect(activeBeforeEscalate?.recommendation).toBe('upgrade_to_l3');
    expect(
      bypassSnap.observability?.auditRecords.filter(
        (a) => a.assetId === mergedCand.id && a.outcome === 'skill_bypass',
      ),
    ).toHaveLength(2);

    // Step 2: escalate_l3_gate -> sets delivery_gate: true on SKILL.md without writing rules.json deliveryContracts
    const runShBefore = await readFile(skill.scriptPath, 'utf8');
    const escRes = workbench.evolveSkillAsset(mergedCand.id, 'escalate_l3_gate');
    expect(escRes.ok).toBe(true);
    expect(escRes.message).toContain('提交前必跑验收');
    expect(await readFile(skill.scriptPath, 'utf8')).toBe(runShBefore);

    const skillMdAfterEsc = await readFile(skill.skillMdPath, 'utf8');
    expect(skillMdAfterEsc).toContain('delivery_gate: true');

    const privateRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    expect(existsSync(privateRulesPath)).toBe(false);

    // Add a delivery_contract hit to verify gateBlockCount
    const dbGateHit = new DatabaseSync(dbPath);
    try {
      dbGateHit
        .prepare(
          `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id)
           VALUES ('hit-gate-1', ?, 'claude-code', ?, ?, 'delivery_contract', 'deny', 'bash', 'git commit -m "wip"', ?)`,
        )
        .run(now + 600, repoDir, `skill-gate:${skill.slug}`, mergedCand.id);
    } finally {
      dbGateHit.close();
    }

    const afterEscSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 1000 });
    const activeAfterEsc = afterEscSnap.observability?.activeRules.find(
      (r) => r.assetId === mergedCand.id,
    );
    expect(activeAfterEsc?.deliveryGateEnabled).toBe(true);
    expect(activeAfterEsc?.deliveryGateEligible).toBe(true);
    expect(activeAfterEsc?.gateBlockCount).toBe(1);
    expect(activeAfterEsc?.status).toBe('effective');

    // Step 3: revoke_l3_gate -> clears gate, cleans any legacy deliveryContract, keeps script
    await mkdir(path.dirname(privateRulesPath), { recursive: true });
    await writeFile(
      privateRulesPath,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [],
        deliveryContracts: [
          {
            id: `skill-gate:${skill.slug}`,
            whenModified: ['macos/**'],
            requireVerify: ['npm run typecheck'],
            assetId: mergedCand.id,
          },
        ],
      }),
      'utf8',
    );
    const revRes = workbench.evolveSkillAsset(mergedCand.id, 'revoke_l3_gate');
    expect(revRes.ok).toBe(true);
    expect(revRes.message).toContain('提交前必跑验收');
    expect(existsSync(skill.scriptPath)).toBe(true);
    expect(await readFile(skill.skillMdPath, 'utf8')).toContain('delivery_gate: false');
    const rulesJsonAfterRev = JSON.parse(await readFile(privateRulesPath, 'utf8')) as {
      deliveryContracts: unknown[];
    };
    expect(rulesJsonAfterRev.deliveryContracts).toHaveLength(0);

    // Re-escalate when legacy skill-gate exists -> enables gate and strips legacy deliveryContract
    await writeFile(
      privateRulesPath,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [],
        deliveryContracts: [
          {
            id: `skill-gate:${skill.slug}`,
            whenModified: ['macos/**'],
            requireVerify: ['npm run typecheck'],
            assetId: mergedCand.id,
          },
        ],
      }),
      'utf8',
    );
    expect(workbench.evolveSkillAsset(mergedCand.id, 'escalate_l3_gate').ok).toBe(true);
    const rulesJsonAfterReEsc = JSON.parse(await readFile(privateRulesPath, 'utf8')) as {
      deliveryContracts: unknown[];
    };
    expect(rulesJsonAfterReEsc.deliveryContracts).toHaveLength(0);

    // Step 4: disableActiveAsset -> uninstalls skill & symlinks, cleans active L3 gate, archives L2 as disabled_by_user
    const disableRes = workbench.disableActiveAsset(mergedCand.id);
    expect(disableRes.ok).toBe(true);

    expect(existsSync(skill.skillDir)).toBe(false);
    expect(existsSync(path.join(repoDir, '.agents', 'skills', skill.skillName))).toBe(false);
    expect(existsSync(path.join(repoDir, '.claude', 'skills', skill.skillName))).toBe(false);

    const rulesJsonAfterDisable = JSON.parse(await readFile(privateRulesPath, 'utf8')) as {
      deliveryContracts: unknown[];
    };
    expect(rulesJsonAfterDisable.deliveryContracts).toHaveLength(0);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const oldL2Row = verifyDb
        .prepare('SELECT status, dismiss_reason FROM assets WHERE asset_id = ?')
        .get(mergedCand.id) as { status: string; dismiss_reason: string };
      expect(oldL2Row.status).toBe('archived');
      expect(oldL2Row.dismiss_reason).toBe('disabled_by_user');
    } finally {
      verifyDb.close();
    }

    const afterDisableSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 2000 });
    expect(afterDisableSnap.observability?.activeRules.some((r) => r.assetId === mergedCand.id)).toBe(
      false,
    );
  });

  it('2. distill_evolve_skill IPC 全链路与 disableActiveAsset 清理门禁契约', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'ipc-skill-repo');
    await mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const now = Date.now();

    const db = createTraceDb(dbPath);
    try {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-ipc-1', 'claude-code', 'ipc-skill-repo', repoDir, now - 20_000, now - 1_000);
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-ipc-2', 'codex', 'ipc-skill-repo', repoDir, now - 18_000, now - 500);

      const payload = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run check:purity', samples: ['npm run check:purity'] },
          { step: 2, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
        ],
      });
      const insertWf = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'ipc-skill-repo', 'wf-ipc-chain', ?, ?, 0.92, '[]', ?, 'raw')`,
      );
      insertWf.run('sig-ipc-1', 's-ipc-1', now - 10_000, payload);
      insertWf.run('sig-ipc-2', 's-ipc-2', now - 9_000, payload);
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ autoL2ScriptsEnabled: true });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const cand = snap.candidates.find((c) => c.detectorId === 'workflow_skill');
    expect(cand).toBeDefined();
    expect(workbench.applyDecision({ candidateId: cand!.id, action: 'promote' }).ok).toBe(true);

    const socketPath = path.join(home, 'pulse-evolve.sock');
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const msgs: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => msgs.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    client.send({
      type: 'distill_evolve_skill',
      assetId: cand!.id,
      action: 'escalate_l3_gate',
    });

    const escAck = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'distill_evolve_skill',
        ),
      'distill_evolve_skill ack',
    );
    expect(escAck.ok).toBe(true);
    expect(escAck.detail).toContain('提交前必跑验收');

    const updateMsg = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distilledObservability?.activeRules.some(
              (r) => r.assetId === cand!.id && r.deliveryGateEnabled === true,
            ) === true,
        ),
      'asset_candidates_update with deliveryGateEnabled=true',
    );
    expect(updateMsg.distilledObservability?.activeRules[0]?.deliveryGateEnabled).toBe(true);

    const privateRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    expect(existsSync(privateRulesPath)).toBe(false);

    // Pre-seed a legacy skill-gate contract to confirm disableActiveAsset still cleans legacy entries
    const activeSkills = listExecutableSkillsSync({ homeDir: home, vigilRoot });
    const ipcSkillSlug = activeSkills[0]!.slug;
    await mkdir(path.dirname(privateRulesPath), { recursive: true });
    await writeFile(
      privateRulesPath,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [],
        deliveryContracts: [
          {
            id: `skill-gate:${ipcSkillSlug}`,
            whenModified: ['src/**'],
            requireVerify: ['npm run typecheck'],
            assetId: cand!.id,
          },
        ],
      }),
      'utf8',
    );

    // Disable active L2 skill directly -> must also clean up legacy skill-gate deliveryContract
    const disableRes = workbench.disableActiveAsset(cand!.id);
    expect(disableRes.ok).toBe(true);
    const rulesAfterDisable = JSON.parse(await readFile(privateRulesPath, 'utf8')) as {
      deliveryContracts: unknown[];
    };
    expect(rulesAfterDisable.deliveryContracts).toHaveLength(0);
  });

  it('refreshSnapshotAfterMutation incrementally removes promoted skill and refreshes observability', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'vigil-fast-snap-'));
    cleanupFns.push(() => rm(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, 'home');
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(tmp, 'fast-repo');
    await mkdir(repoDir, { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const now = Date.now();

    const db = createTraceDb(dbPath);
    try {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-fast-1', 'claude-code', 'fast-repo', repoDir, now - 20_000, now - 1_000);
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-fast-2', 'codex', 'fast-repo', repoDir, now - 18_000, now - 500);

      const payload = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
          { step: 2, skeleton: 'npm run build', samples: ['npm run build'] },
        ],
      });
      const insertWf = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'fast-repo', 'wf-fast-chain', ?, ?, 0.92, '[]', ?, 'raw')`,
      );
      insertWf.run('sig-fast-1', 's-fast-1', now - 10_000, payload);
      insertWf.run('sig-fast-2', 's-fast-2', now - 9_000, payload);
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ autoL2ScriptsEnabled: true });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const before = workbench.getWorkbenchSnapshot({ nowMs: now });
    const cand = before.candidates.find((c) => c.detectorId === 'workflow_skill');
    expect(cand).toBeDefined();
    expect(before.observability?.activeRules.length ?? 0).toBe(0);

    const promoteRes = workbench.applyDecision({ candidateId: cand!.id, action: 'promote' });
    expect(promoteRes.ok).toBe(true);

    const after = workbench.refreshSnapshotAfterMutation({
      nowMs: now + 50,
      removedCandidateId: cand!.id,
      pruneCoveredSkills: true,
      refreshObservability: true,
    });
    expect(after.candidates.some((c) => c.id === cand!.id)).toBe(false);
    expect(after.observability?.activeRules.some((r) => r.assetId === cand!.id)).toBe(true);

    // Disable active asset -> refreshSnapshotAfterMutation({ restoredAssetId }) immediately brings it back
    const disableRes = workbench.disableActiveAsset(cand!.id);
    expect(disableRes.ok).toBe(true);
    expect(disableRes.message).toContain('已退回「规则管理 → 待审建议」列表');

    const restored = workbench.refreshSnapshotAfterMutation({
      nowMs: now + 80,
      restoredAssetId: cand!.id,
      refreshObservability: true,
    });
    expect(restored.candidates.some((c) => c.id === cand!.id)).toBe(true);
    expect(restored.observability?.activeRules.some((r) => r.assetId === cand!.id)).toBe(false);
    expect(restored.unreadCandidateCount).toBe(0);
  });

  it('3. 非验收类工具技能下发 deliveryGateEligible=false 且拒绝 escalate_l3_gate', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'probe-repo');
    await mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const now = Date.now();

    const db = createTraceDb(dbPath);
    try {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-probe-1', 'claude-code', 'probe-repo', repoDir, now - 20_000, now - 1_000);
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-probe-2', 'codex', 'probe-repo', repoDir, now - 18_000, now - 500);

      const payload = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'node scripts/probe.mjs', samples: ['node scripts/probe.mjs'] },
          {
            step: 2,
            skeleton: 'bash scripts/restart.sh',
            samples: ['bash scripts/restart.sh'],
          },
        ],
      });
      const insertWf = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'probe-repo', 'wf-probe-chain', ?, ?, 0.92, '[]', ?, 'raw')`,
      );
      insertWf.run('sig-probe-1', 's-probe-1', now - 10_000, payload);
      insertWf.run('sig-probe-2', 's-probe-2', now - 9_000, payload);
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ autoL2ScriptsEnabled: true });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const cand = snap.candidates.find((c) => c.detectorId === 'workflow_skill');
    expect(cand).toBeDefined();
    expect(workbench.applyDecision({ candidateId: cand!.id, action: 'promote' }).ok).toBe(true);

    const activeSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 100 });
    const rule = activeSnap.observability?.activeRules.find((r) => r.assetId === cand!.id);
    expect(rule).toBeDefined();
    expect(rule?.deliveryGateEligible).toBe(false);
    expect(rule?.deliveryGateEnabled).toBe(false);

    const escRes = workbench.evolveSkillAsset(cand!.id, 'escalate_l3_gate');
    expect(escRes.ok).toBe(false);
    expect(escRes.message).toBe(
      '该技能不包含测试、检查或构建验证步骤，不适合设为提交前必跑验收',
    );
  });
});
