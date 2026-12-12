import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import {
  defaultGlobalPolicyPath,
  privateProjectPolicyPath,
  repoPolicyPath,
} from '../src/adapters/policy/fs-policy-loader.js';
import {
  deleteCommandGuardRuleSync,
  listPersistedPolicyRulesSync,
  upsertCommandGuardRuleSync,
} from '../src/adapters/policy/fs-policy-writer.js';
import { SqliteAssetWorkbenchAdapter } from '../src/adapters/smartflow/asset-workbench.js';
import {
  computeCorrectionFingerprint,
  listLiveCorrectionClusters,
  readPolicyHitCountsBestEffort,
  recordLiveCorrectionBestEffort,
} from '../src/adapters/smartflow/correction-recorder.js';
import { recordPolicyHitBestEffort } from '../src/adapters/smartflow/policy-hit-recorder.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  InteractionRequest,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const TS = 1_736_000_000_000;
const TEMP_DIRS: string[] = [];
const CLEANUP: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Ignore cleanup errors
    }
  }
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'agentpulse-phase4-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 4000,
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

describe('Phase 4: Visual Policy Rules CRUD & Live Correction Backflow', () => {
  it('1. FsPolicyWriter CRUD：创建、切换启用状态、更新、正则校验、保留 codeRules/deliveryContracts 及路径越权防护', () => {
    const baseDir = makeTempDir();
    const homeDir = path.join(baseDir, 'home');
    const vigilRoot = path.join(baseDir, 'vigil');
    const repoCwd = path.join(baseDir, 'my-repo');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(vigilRoot, { recursive: true });
    mkdirSync(repoCwd, { recursive: true });

    // Seed global policy with an existing codeRule & deliveryContract to verify preservation
    const globalPath = defaultGlobalPolicyPath(homeDir);
    mkdirSync(path.dirname(globalPath), { recursive: true });
    writeFileSync(
      globalPath,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [
          {
            id: 'code-1',
            files: ['src/**/*.ts'],
            forbidPattern: 'eval\\(',
            severity: 'red',
            reason: '禁止 eval',
          },
        ],
        deliveryContracts: [
          {
            id: 'contract-1',
            whenModified: ['src/**/*.ts'],
            requireVerify: ['npm run typecheck'],
            label: 'TS 类型检查',
            verifyHint: 'npm run typecheck',
          },
        ],
      }),
      'utf8',
    );

    // Seed repo policy (read-only in CRUD delete)
    const repoRulesPath = repoPolicyPath(repoCwd);
    mkdirSync(path.dirname(repoRulesPath), { recursive: true });
    writeFileSync(
      repoRulesPath,
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'repo-guard-1',
            pattern: 'git\\s+push\\s+--force',
            action: 'confirm',
            reason: '仓库强推需确认',
          },
        ],
        codeRules: [],
        deliveryContracts: [],
      }),
      'utf8',
    );

    // Invalid regex rejected cleanly
    const invalidRes = upsertCommandGuardRuleSync({
      scope: 'global',
      pattern: '[unclosed',
      action: 'deny',
      reason: 'bad regex',
      homeDir,
      vigilRoot,
    });
    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.error).toBeTruthy();

    // Create global rule (allow)
    const createdGlobal = upsertCommandGuardRuleSync({
      scope: 'global',
      pattern: '^npm\\s+test$',
      action: 'allow',
      reason: '安全单测自动放行',
      homeDir,
      vigilRoot,
    });
    expect(createdGlobal.ok).toBe(true);
    expect(createdGlobal.ruleId).toMatch(/^rule-/);
    expect(createdGlobal.filePath).toBe(globalPath);

    // Create private_project rule
    const createdPrivate = upsertCommandGuardRuleSync({
      scope: 'private_project',
      cwd: repoCwd,
      pattern: 'rm\\s+-rf\\s+src',
      action: 'deny',
      reason: '禁止删除源码目录',
      homeDir,
      vigilRoot,
    });
    expect(createdPrivate.ok).toBe(true);
    expect(createdPrivate.filePath).toBe(
      privateProjectPolicyPath(repoCwd, { homeDir, vigilRoot }),
    );

    // Toggle disabled + update pattern/action on global rule
    const updatedGlobal = upsertCommandGuardRuleSync({
      scope: 'global',
      ruleId: createdGlobal.ruleId,
      pattern: '^npx\\s+vitest',
      action: 'confirm',
      reason: '测试前确认',
      enabled: false,
      homeDir,
      vigilRoot,
    });
    expect(updatedGlobal.ok).toBe(true);
    expect(updatedGlobal.ruleId).toBe(createdGlobal.ruleId);

    // List across global + deduplicated workspaces + hit counts
    const hitCounts = new Map<string, number>([
      [createdPrivate.ruleId, 7],
      ['repo-guard-1', 3],
    ]);
    const listed = listPersistedPolicyRulesSync(
      [
        { cwd: repoCwd, projectName: 'my-repo' },
        { cwd: repoCwd, projectName: 'my-repo' }, // duplicate workspace should be deduplicated
      ],
      { homeDir, vigilRoot, hitCountByRuleId: hitCounts },
    );
    expect(listed.globalPolicyPath).toBe(globalPath);
    expect(listed.rules).toHaveLength(3);

    const globalRule = listed.rules.find((r) => r.id === createdGlobal.ruleId);
    expect(globalRule).toMatchObject({
      scope: 'global',
      pattern: '^npx\\s+vitest',
      action: 'confirm',
      reason: '测试前确认',
      enabled: false,
      hitCount: 0,
    });

    const privateRule = listed.rules.find((r) => r.id === createdPrivate.ruleId);
    expect(privateRule).toMatchObject({
      scope: 'private_project',
      projectName: 'my-repo',
      cwd: repoCwd,
      action: 'deny',
      enabled: true,
      hitCount: 7,
    });

    const repoRule = listed.rules.find((r) => r.id === 'repo-guard-1');
    expect(repoRule).toMatchObject({
      scope: 'repo',
      hitCount: 3,
    });

    // Verify codeRules and deliveryContracts were preserved untouched in globalPath
    const parsedGlobal = JSON.parse(readFileSync(globalPath, 'utf8')) as {
      codeRules: unknown[];
      deliveryContracts: unknown[];
    };
    expect(parsedGlobal.codeRules).toHaveLength(1);
    expect(parsedGlobal.deliveryContracts).toHaveLength(1);

    // Security guard: refuse deleting repo rules or arbitrary outside files
    const blockedRepoDelete = deleteCommandGuardRuleSync({
      filePath: repoRulesPath,
      ruleId: 'repo-guard-1',
      homeDir,
      vigilRoot,
    });
    expect(blockedRepoDelete.ok).toBe(false);
    expect(existsSync(repoRulesPath)).toBe(true);

    const blockedEscapeDelete = deleteCommandGuardRuleSync({
      filePath: path.join(baseDir, 'outside.json'),
      ruleId: 'x',
      homeDir,
      vigilRoot,
    });
    expect(blockedEscapeDelete.ok).toBe(false);

    // Delete from global and private_project succeeds and preserves codeRules/deliveryContracts
    const delGlobal = deleteCommandGuardRuleSync({
      filePath: globalPath,
      ruleId: createdGlobal.ruleId,
      homeDir,
      vigilRoot,
    });
    expect(delGlobal.ok).toBe(true);
    const parsedGlobalAfterDelete = JSON.parse(readFileSync(globalPath, 'utf8')) as {
      commandGuards: unknown[];
      codeRules: unknown[];
      deliveryContracts: unknown[];
    };
    expect(parsedGlobalAfterDelete.commandGuards).toHaveLength(0);
    expect(parsedGlobalAfterDelete.codeRules).toHaveLength(1);
    expect(parsedGlobalAfterDelete.deliveryContracts).toHaveLength(1);

    const delPrivate = deleteCommandGuardRuleSync({
      filePath: createdPrivate.filePath,
      ruleId: createdPrivate.ruleId,
      homeDir,
      vigilRoot,
    });
    expect(delPrivate.ok).toBe(true);
  });

  it('2. CorrectionRecorder：单次纠偏不聚类，2 次同指纹纠偏聚类，且读取 policy_hits 真实命中计数', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'trace.db');

    // Fingerprint determinism checks
    const fp1 = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: 'git   push --force origin main',
      title: '强推分支',
    });
    const fp2 = computeCorrectionFingerprint({
      kind: 'approval_deny',
      command: 'git push origin feature-x',
      title: '强推其他分支',
    });
    expect(fp1).toBe(fp2);

    // 1 event -> 0 clusters
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: '/tmp/proj-a',
        projectName: 'proj-a',
        title: '强推分支',
        command: 'git push --force origin main',
        reason: '不要强推',
        sessionId: 'sess-1',
        timestamp: TS,
      },
      dbPath,
    );
    expect(listLiveCorrectionClusters({ dbPath, minCount: 2, nowMs: TS + 1000 })).toHaveLength(0);

    // 2nd similar event -> 1 cluster with count === 2
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'codex',
        cwd: '/tmp/proj-a',
        projectName: 'proj-a',
        title: '强推分支',
        command: 'git push -f origin dev',
        reason: '禁止强推远程',
        sessionId: 'sess-2',
        timestamp: TS + 500,
      },
      dbPath,
    );
    const clusters = listLiveCorrectionClusters({ dbPath, minCount: 2, nowMs: TS + 1000 });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.count).toBe(2);
    expect(clusters[0]!.distinctSessionCount).toBe(2);
    expect(clusters[0]!.sampleEvents).toHaveLength(2);

    // Also test wave_rollback clustering
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'pi',
        cwd: '/tmp/proj-a',
        title: '波次变更回退',
        sessionId: 'sess-1',
        timestamp: TS + 600,
      },
      dbPath,
    );
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'pi',
        cwd: '/tmp/proj-a',
        title: '波次变更回退',
        sessionId: 'sess-2',
        timestamp: TS + 700,
      },
      dbPath,
    );
    const allClusters = listLiveCorrectionClusters({ dbPath, minCount: 2, nowMs: TS + 1000 });
    expect(allClusters).toHaveLength(2);

    // Policy hit counts
    recordPolicyHitBestEffort(
      {
        agent: 'claude-code',
        ruleId: 'deny-abc',
        ruleKind: 'command_guard',
        decision: 'deny',
        timestamp: TS,
      },
      dbPath,
    );
    recordPolicyHitBestEffort(
      {
        agent: 'codex',
        ruleId: 'deny-abc',
        ruleKind: 'command_guard',
        decision: 'deny',
        timestamp: TS + 10,
      },
      dbPath,
    );
    recordPolicyHitBestEffort(
      {
        agent: 'pi',
        ruleId: 'confirm-xyz',
        ruleKind: 'command_guard',
        decision: 'confirm',
        timestamp: TS + 20,
      },
      dbPath,
    );
    const counts = readPolicyHitCountsBestEffort(dbPath);
    expect(counts.get('deny-abc')).toBe(2);
    expect(counts.get('confirm-xyz')).toBe(1);
  });

  it('3. SqliteAssetWorkbenchAdapter：>= 2 次同指纹 live_correction 自动浮现候选，并支持 dismiss/promote 消解', () => {
    const baseDir = makeTempDir();
    const homeDir = path.join(baseDir, 'home');
    const vigilRoot = path.join(baseDir, 'vigil');
    const smartflowDir = path.join(homeDir, '.smartflow');
    const projectDir = path.join(baseDir, 'demo-app');
    mkdirSync(smartflowDir, { recursive: true });
    mkdirSync(vigilRoot, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const dbPath = path.join(smartflowDir, 'trace.db');
    // Seed minimal assets table so applyDecision(dismiss) works cleanly
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS assets (
        asset_id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_key TEXT,
        title TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        signal_fingerprint TEXT,
        target_paths_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        evidence_signal_ids TEXT NOT NULL,
        violation_count INTEGER DEFAULT 0,
        last_hit_at INTEGER,
        created_at INTEGER NOT NULL,
        adopted_at INTEGER,
        source_digest TEXT,
        ai_review_json TEXT,
        final_content TEXT,
        dismiss_reason TEXT
      );
    `);
    db.close();

    const now = Date.now();
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: projectDir,
        projectName: 'demo-app',
        title: '拦截删除数据库',
        command: 'rm -rf data/prod.db',
        reason: '禁止直接删除数据库文件',
        sessionId: 's-1',
        timestamp: now - 2000,
      },
      dbPath,
    );
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: projectDir,
        projectName: 'demo-app',
        title: '拦截删除数据库',
        command: 'rm -rf data/dev.db',
        reason: '禁止直接删除数据库文件',
        sessionId: 's-2',
        timestamp: now - 1000,
      },
      dbPath,
    );
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'codex',
        cwd: projectDir,
        projectName: 'demo-app',
        title: '波次变更回退',
        detail: '已回退 2 个文件',
        reason: '禁止批量覆盖未测试的核心路由文件',
        sessionId: 's-3',
        timestamp: now - 500,
      },
      dbPath,
    );
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'codex',
        cwd: projectDir,
        projectName: 'demo-app',
        title: '波次变更回退',
        detail: '已回退 1 个文件',
        reason: '禁止批量覆盖未测试的核心路由文件',
        sessionId: 's-4',
        timestamp: now - 100,
      },
      dbPath,
    );

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir,
      vigilRoot,
    });
    const candidates = workbench.listCandidates();
    expect(candidates).toHaveLength(2);

    const cmdCandidate = candidates.find((c) => c.exportKind === 'l3_hook');
    expect(cmdCandidate).toBeDefined();
    expect(cmdCandidate!.id).toMatch(/^sf_corr_/);
    expect(cmdCandidate!.source).toBe('live_correction');
    expect(cmdCandidate!.hitCount).toBe(2);
    expect(cmdCandidate!.distinctSessionCount).toBe(2);
    expect(cmdCandidate!.evidences).toHaveLength(2);

    const rollbackCandidate = candidates.find((c) => c.exportKind === 'l1_rule');
    expect(rollbackCandidate).toBeDefined();
    expect(rollbackCandidate!.source).toBe('live_correction');
    expect(rollbackCandidate!.hitCount).toBe(2);

    // Promote command candidate to vigil private policy
    const promoteRes = workbench.applyDecision({
      candidateId: cmdCandidate!.id,
      action: 'promote',
    });
    expect(promoteRes.ok).toBe(true);

    // Dismiss rollback candidate
    const dismissRes = workbench.applyDecision({
      candidateId: rollbackCandidate!.id,
      action: 'dismiss',
      dismissReason: 'one_off',
    });
    expect(dismissRes.ok).toBe(true);

    // Both handled candidates no longer appear
    expect(workbench.listCandidates()).toHaveLength(0);
  });

  it('4. UnixSocketServer + LiveDaemon 端到端：规则 CRUD 广播 approval_audit_update、record_live_correction 与 deny 回流', async () => {
    const baseDir = makeTempDir();
    const homeDir = path.join(baseDir, 'home');
    const vigilRoot = path.join(baseDir, 'vigil');
    const projectDir = path.join(baseDir, 'workspace-proj');
    const smartflowDir = path.join(homeDir, '.smartflow');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(vigilRoot, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(smartflowDir, { recursive: true });
    const socketPath = path.join(baseDir, 'pulse.sock');
    const dbPath = path.join(smartflowDir, 'trace.db');

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir,
      vigilRoot,
    });

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      homeDir,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    CLEANUP.push(() => client.close());

    const snap = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'initial snapshot',
    );
    expect(snap.approvalAudit?.globalPolicyPath).toBe(defaultGlobalPolicyPath(homeDir));

    // Upsert global rule via IPC
    client.send({
      type: 'policy_rule_upsert',
      scope: 'global',
      pattern: 'curl\\s+.*\\|\\s*sh',
      action: 'deny',
      reason: '禁止管道执行远端脚本',
    });

    const upsertAck = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_rule_upsert',
        ),
      'policy_rule_upsert ack',
    );
    expect(upsertAck.ok).toBe(true);

    const auditAfterUpsert = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedRules?.length ?? 0) > 0,
        ),
      'approval_audit_update after upsert',
    );
    const insertedRule = auditAfterUpsert.audit.persistedRules![0]!;
    expect(insertedRule.pattern).toBe('curl\\s+.*\\|\\s*sh');
    expect(insertedRule.action).toBe('deny');

    // Delete rule via IPC
    client.send({
      type: 'policy_rule_delete',
      filePath: insertedRule.filePath,
      ruleId: insertedRule.id,
    });

    const deleteAck = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_rule_delete',
        ),
      'policy_rule_delete ack',
    );
    expect(deleteAck.ok).toBe(true);

    await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedRules?.length ?? 0) === 0,
        ),
      'approval_audit_update after delete',
    );

    // Record live correction via IPC + InteractionBroker deny backflow
    client.send({
      type: 'record_live_correction',
      kind: 'approval_deny_rule',
      agent: 'claude-code',
      cwd: projectDir,
      projectName: 'workspace-proj',
      title: '禁止强推主分支',
      command: 'git push --force origin main',
      reason: '必须先确认再强推远程主分支',
      sessionId: 'sess-ipc-1',
    });
    const corrAck = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'record_live_correction',
        ),
      'record_live_correction ack',
    );
    expect(corrAck.ok).toBe(true);

    client.send({
      type: 'record_live_correction',
      kind: 'approval_deny_rule',
      agent: 'claude-code',
      cwd: projectDir,
      projectName: 'workspace-proj',
      title: '禁止强推主分支',
      command: 'git push --force origin main',
      reason: '必须先确认再强推远程主分支',
      sessionId: 'sess-ipc-2',
    });

    await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.assetCandidates.some((c) => c.source === 'live_correction'),
        ),
      'asset_candidates_update with live_correction',
    );

    // Test InteractionBroker deny -> live_correction_events
    const permReq: InteractionRequest = {
      requestId: 'req-deny-corr-1',
      kind: 'permission',
      agentType: 'claude-code',
      sessionId: 'sess-deny-1',
      cwd: projectDir,
      projectName: 'workspace-proj',
      toolName: 'Bash',
      command: 'chmod -R 777 /tmp/bad',
      createdAt: Date.now(),
      expiresAt: Date.now() + 30_000,
    };
    const pendingPromise = daemon.handleInteractionRequest(permReq, { hasSubscribers: true });
    await waitFor(
      () =>
        messages.find(
          (m) => m.type === 'interaction_prompt' && m.request.requestId === 'req-deny-corr-1',
        ),
      'interaction_prompt for deny',
    );
    daemon.handleInteractionResponse({
      requestId: 'req-deny-corr-1',
      action: 'deny',
      reason: '不要随意 777',
    });
    const res = await pendingPromise;
    expect(res.action).toBe('deny');

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const corrRow = db
      .prepare("SELECT kind, command, reason FROM live_correction_events WHERE kind = 'approval_deny'")
      .get() as { kind?: string; command?: string; reason?: string } | undefined;
    db.close();
    expect(corrRow).toMatchObject({
      kind: 'approval_deny',
      command: 'chmod -R 777 /tmp/bad',
      reason: '不要随意 777',
    });
  });
});
