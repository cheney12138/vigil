import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { FsArtifactRegistry } from '../src/adapters/managed-artifacts/fs-artifact-registry.js';
import { writeExecutableSkillSync } from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  vigilHandbookDir,
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
} from '../src/adapters/managed-artifacts/paths.js';
import {
  SqliteAssetWorkbenchAdapter,
  overlapsL0EfficiencyPlaybook,
} from '../src/adapters/smartflow/asset-workbench.js';
import { recordPolicyHitBestEffort } from '../src/adapters/smartflow/policy-hit-recorder.js';
import { handleAgyPreToolUse } from '../src/app/agy-hook.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleCopilotHook } from '../src/app/copilot-hook.js';
import { handleDshHook } from '../src/app/dsh-hook.js';
import { archiveWorkbenchAssetsForUninstalledItems } from '../src/app/live-daemon.js';
import { evaluateFileMutationPreToolGuard } from '../src/app/policy-pretool-guard.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-p0p1-'): Promise<string> {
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

function createTraceSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      project_key TEXT,
      cwd TEXT,
      started_at INTEGER,
      last_active_at INTEGER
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
    CREATE TABLE interaction_verdicts (
      episode_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_key TEXT,
      user_turn_id TEXT NOT NULL,
      prompt_version TEXT,
      model_id TEXT,
      tier TEXT,
      feature_key TEXT,
      category TEXT,
      scope TEXT,
      canonical_topic TEXT NOT NULL,
      human_summary TEXT NOT NULL,
      export_target TEXT,
      draft_content TEXT,
      confidence REAL,
      evidence_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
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
      content_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      evidence_signal_ids TEXT NOT NULL,
      violation_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      created_at INTEGER NOT NULL,
      adopted_at INTEGER
    );
  `);
}

describe('P0/P1/P2 backend architecture hardening', () => {
  it('1. reconciles FsArtifactRegistry uninstall with trace.db/assets (archived) & signals (raw) so workbench resurfaces candidate', async () => {
    const home = await makeTempDir('vigil-reconcile-');
    const smartflowDir = path.join(home, '.smartflow');
    const repoDir = path.join(home, 'work', 'demo-repo');
    await mkdir(smartflowDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      path.join(smartflowDir, 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    const now = Date.now();

    for (const [idx, sid] of ['s1', 's2', 's3'].entries()) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(sid, 'claude-code', 'demo-repo', repoDir, now - 10_000, now - idx * 100);

      db.prepare(
        `INSERT INTO signals
         (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'trap', 'demo-repo', 'trap:xcode:1', ?, ?, 0.92, ?, ?, 'raw')`,
      ).run(
        `sig-trap-${idx}`,
        sid,
        now - idx * 50,
        JSON.stringify([`inv-${idx}`]),
        JSON.stringify({
          cmdPrefix: 'xcodebuild',
          act1: {
            rawCommand: 'xcodebuild -scheme App',
            errorSnippet: 'error: missing -destination flag',
          },
          act3: {
            rawCommand: 'xcodebuild -scheme App -destination platform=macOS',
          },
        }),
      );
    }
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const initialCandidates = workbench.listCandidates();
    const trapCandidate = initialCandidates.find((c) => c.rawSignalFingerprint === 'trap:xcode:1');
    expect(trapCandidate).toBeDefined();
    expect(trapCandidate?.projectKey).toBe('demo-repo');

    // Promote to Vigil private handbook rule
    const promoteRes = workbench.applyDecision({
      candidateId: trapCandidate!.id,
      action: 'promote',
      targetOptionId: 'vigil:handbook:project',
    });
    expect(promoteRes.ok).toBe(true);
    expect(existsSync(vigilProjectHandbookPath(repoDir, { homeDir: home }))).toBe(true);

    // Check trace.db/assets & signals after promotion
    const dbAfterPromote = new DatabaseSync(dbPath, { readOnly: true });
    const assetRow = dbAfterPromote
      .prepare('SELECT status, signal_fingerprint, project_key FROM assets WHERE asset_id = ?')
      .get(trapCandidate!.id) as {
      status: string;
      signal_fingerprint: string;
      project_key: string;
    };
    expect(assetRow.status).toBe('active');
    expect(assetRow.signal_fingerprint).toBe('trap:xcode:1');
    expect(assetRow.project_key).toBe('demo-repo');

    const promotedSignals = dbAfterPromote
      .prepare("SELECT status FROM signals WHERE fingerprint = 'trap:xcode:1'")
      .all() as Array<{ status: string }>;
    expect(promotedSignals.every((s) => s.status === 'promoted')).toBe(true);
    dbAfterPromote.close();

    // Candidate is hidden while active
    expect(workbench.listCandidates().some((c) => c.id === trapCandidate!.id)).toBe(false);

    // Uninstall via FsArtifactRegistry with onArtifactsUninstalled wired
    const handbookStore = new FsHandbookStore({ homeDir: home });
    let callbackErrorTriggered = false;
    const failingRegistry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore,
      onArtifactsUninstalled: () => {
        callbackErrorTriggered = true;
        throw new Error('simulated DB lock');
      },
    });
    // Fail-open check: throwing in callback must NOT break disk uninstall!
    await handbookStore.upsertRule({
      id: 'dummy-failopen-rule',
      title: 'fail-open 校验规则',
      body: '临时规则用于验证卸载回调异常不阻塞磁盘卸载',
      scope: 'global',
      topic: 'context',
      origin: 'test',
    });
    const dummyUninstallRes = await failingRegistry.uninstallById('handbook-rule:dummy-failopen-rule');
    expect(dummyUninstallRes.ok).toBe(true);
    expect(callbackErrorTriggered).toBe(true);

    // Wire real reconciliation callback
    const registry = new FsArtifactRegistry({
      homeDir: home,
      handbookStore,
      onArtifactsUninstalled: (items, mode) => {
        archiveWorkbenchAssetsForUninstalledItems(workbench, items, mode);
      },
    });
    const snapshot = await registry.inspectSnapshot();
    expect(snapshot.items.some((i) => i.id === `handbook-rule:${trapCandidate!.id}`)).toBe(true);
    const uninstallRes = await registry.uninstallById(`handbook-rule:${trapCandidate!.id}`);
    expect(uninstallRes.ok).toBe(true);
    expect(uninstallRes.removedIds).toContain(`handbook-rule:${trapCandidate!.id}`);

    // Verify DB reconciled: assets -> archived, signals -> raw
    const dbAfterUninstall = new DatabaseSync(dbPath, { readOnly: true });
    const archivedAsset = dbAfterUninstall
      .prepare('SELECT status, dismiss_reason FROM assets WHERE asset_id = ?')
      .get(trapCandidate!.id) as { status: string; dismiss_reason: string };
    expect(archivedAsset.status).toBe('archived');
    expect(archivedAsset.dismiss_reason).toBe('uninstalled');

    const resetSignals = dbAfterUninstall
      .prepare("SELECT status FROM signals WHERE fingerprint = 'trap:xcode:1'")
      .all() as Array<{ status: string }>;
    expect(resetSignals.every((s) => s.status === 'raw')).toBe(true);
    dbAfterUninstall.close();

    // Candidate resurfaces in workbench!
    expect(workbench.listCandidates().some((c) => c.id === trapCandidate!.id)).toBe(true);
  });

  it('2. surfaces violated L1_RULE at top as l3_hook upgrade candidate, archives original L1 as upgraded_to_l3, and cleans disk carrier', async () => {
    const home = await makeTempDir('vigil-violated-');
    const smartflowDir = path.join(home, '.smartflow');
    const repoDir = path.join(home, 'work', 'backend-svc');
    await mkdir(smartflowDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      path.join(smartflowDir, 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    const now = Date.now();

    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'claude-code', 'backend-svc', repoDir, now - 10_000, now);

    // Insert a normal L1 verdict cluster so we verify violated upgrade ranks ABOVE it
    for (const [idx, sid] of ['s1', 's2'].entries()) {
      db.prepare(
        'INSERT OR IGNORE INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(sid, 'claude-code', 'backend-svc', repoDir, now - 5_000, now);
      db.prepare(
        `INSERT INTO interaction_verdicts
         (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
         VALUES (?, ?, 'backend-svc', ?, 'repo_rule', 'domain_context', 'project', '领域术语规范', '接口字段统一使用 camelCase', 'REPO_AGENTS_MD', '接口字段统一使用 camelCase', 0.85, ?, ?)`,
      ).run(
        `ep-normal-${idx}`,
        sid,
        `turn-${idx}`,
        JSON.stringify({
          episodeId: `ep-normal-${idx}`,
          sessionId: sid,
          timestamp: now,
          userText: '接口字段统一使用 camelCase',
        }),
        now,
      );
    }

    // Seed the original L1 rule disk carrier before upgrading to L3
    const l1HandbookPath = vigilProjectHandbookPath(repoDir, { homeDir: home });
    await mkdir(path.dirname(l1HandbookPath), { recursive: true });
    await writeFile(
      l1HandbookPath,
      '<!-- smartflow-asset: asset-l1-log-warn -->\n- **禁止在 Java 代码中使用 log.warn**：严禁在 Java 代码中使用 log.warn\n',
      'utf8',
    );
    expect(existsSync(l1HandbookPath)).toBe(true);

    // Insert a violated L1_RULE asset
    db.prepare(
      `INSERT INTO assets
       (asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, violation_count, last_hit_at, created_at, adopted_at)
       VALUES (?, 'L1_RULE', 'project', 'backend-svc', ?, ?, ?, ?, ?, 'violated', ?, 3, ?, ?, ?)`,
    ).run(
      'asset-l1-log-warn',
      '禁止在 Java 代码中使用 log.warn',
      'cluster:boundary:forbid_log_warn',
      'corr:logwarn123',
      JSON.stringify([l1HandbookPath]),
      'hash1',
      JSON.stringify(['sig-1']),
      now - 100,
      now - 5000,
      now - 4000,
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const candidates = workbench.listCandidates();
    expect(candidates.length).toBeGreaterThanOrEqual(2);

    const top = candidates[0]!;
    expect(top.violatedAssetId).toBe('asset-l1-log-warn');
    expect(top.exportKind).toBe('l3_hook');
    expect(top.evidences[0]?.quote).toContain('该已生效手册规则已复发 3 次，建议升维为 5ms 物理拦截');
    expect(top.previewDiff).toContain('该已生效手册规则已复发 3 次，建议升维为 5ms 物理拦截');

    // Promote the upgrade candidate to L3 vigil:policy:project
    const promoteRes = workbench.applyDecision({
      candidateId: top.id,
      action: 'promote',
      targetOptionId: 'vigil:policy:project',
    });
    expect(promoteRes.ok).toBe(true);

    const policyPath = vigilProjectPolicyPath(repoDir, { homeDir: home });
    expect(existsSync(policyPath)).toBe(true);
    const policyRaw = await readFile(policyPath, 'utf8');
    const parsedPolicy = JSON.parse(policyRaw) as {
      codeRules?: Array<{ forbidPattern?: string }>;
    };
    const pattern = parsedPolicy.codeRules?.[0]?.forbidPattern ?? '';
    expect(pattern).not.toBe('');
    const regex = new RegExp(pattern);
    expect(regex.test('log.warn("x")')).toBe(true);
    expect(regex.test('logger.warn("x")')).toBe(true);

    // Original L1 disk carrier must be cleaned up after upgrading to L3
    expect(existsSync(l1HandbookPath)).toBe(false);

    const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
    const origRow = dbAfter
      .prepare("SELECT status, dismiss_reason FROM assets WHERE asset_id = 'asset-l1-log-warn'")
      .get() as { status: string; dismiss_reason: string | null };
    expect(origRow.status).toBe('archived');
    expect(origRow.dismiss_reason).toBe('upgraded_to_l3');
    const newL3Row = dbAfter
      .prepare('SELECT level, status FROM assets WHERE asset_id = ?')
      .get(top.id) as { level: string; status: string };
    expect(newL3Row.level).toBe('L3_HOOK');
    expect(newL3Row.status).toBe('active');
    dbAfter.close();

    // Upgrade candidate no longer appears after upgrade
    expect(workbench.listCandidates().some((c) => c.violatedAssetId === 'asset-l1-log-warn')).toBe(
      false,
    );
  });

  it('3. surfaces 0-Token signals.correction passing quality gate while filtering one-off chatter', async () => {
    const home = await makeTempDir('vigil-correction-');
    const smartflowDir = path.join(home, '.smartflow');
    const repoDir = path.join(home, 'work', 'ts-app');
    await mkdir(smartflowDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      path.join(smartflowDir, 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    const now = Date.now();

    for (const sid of ['s1', 's2']) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(sid, 'codex', 'ts-app', repoDir, now - 5000, now);
    }

    // Case A: single-session explicit rule compilable to L3 -> MUST surface
    db.prepare(
      `INSERT INTO signals
       (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('corr-l3-1', 'correction', 'ts-app', 'corr:console_log', 's1', ?, 0.9, '["t1"]', ?, 'raw')`,
    ).run(
      now - 100,
      JSON.stringify({
        userText: '严禁在生产代码中残留 console.log',
        matchedKeywords: ['严禁'],
        isRework: true,
      }),
    );

    // Case B: cross-session (2 sessions) non-L3 correction -> MUST surface as L1
    db.prepare(
      `INSERT INTO signals
       (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('corr-l1-1', 'correction', 'ts-app', 'corr:readme_sync', 's1', ?, 0.8, '["t2"]', ?, 'raw')`,
    ).run(
      now - 200,
      JSON.stringify({
        userText: '新增 CLI 参数后要同步更新 README 用法说明',
        matchedKeywords: ['同步'],
        isRework: true,
      }),
    );
    db.prepare(
      `INSERT INTO signals
       (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('corr-l1-2', 'correction', 'ts-app', 'corr:readme_sync', 's2', ?, 0.85, '["t3"]', ?, 'raw')`,
    ).run(
      now - 150,
      JSON.stringify({
        userText: '新增 CLI 参数后要同步更新 README 用法说明',
        matchedKeywords: ['同步'],
        isRework: true,
      }),
    );

    // Case C: single-session chatter -> MUST be filtered out
    db.prepare(
      `INSERT INTO signals
       (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('corr-noise-1', 'correction', 'ts-app', 'corr:chatter', 's1', ?, 0.5, '["t4"]', ?, 'raw')`,
    ).run(
      now - 50,
      JSON.stringify({
        userText: '不对，帮我重新看下这行报错什么意思',
        matchedKeywords: ['不对'],
        isRework: false,
      }),
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    // Without LLM configured, raw signals.correction is cleanly filtered into rejectedCandidates (no raw keyword mining)
    const offlineSnap = workbench.getWorkbenchSnapshot({ hasLlmConfigured: false });
    expect(offlineSnap.candidates.some((c) => c.rawSignalFingerprint === 'corr:chatter')).toBe(false);
    expect(
      offlineSnap.rejectedCandidates.some((r) => r.filteredReasonCode === 'llm_not_configured'),
    ).toBe(true);

    // With cached semantic judge verdicts applied, reusable corrections surface while chatter stays rejected
    workbench.applySemanticVerdict('corr:console_log', {
      reusable: true,
      confidence: 0.92,
      suggestedLayer: 'L3',
      normalizedTitle: '禁止生产代码残留 console.log',
      normalizedConstraint: '严禁在生产代码中残留 `console.log`',
      rationale: '明确工程代码红线',
    });
    workbench.applySemanticVerdict('corr:readme_sync', {
      reusable: true,
      confidence: 0.88,
      suggestedLayer: 'L1',
      normalizedTitle: '新增 CLI 参数同步更新 README',
      normalizedConstraint: '新增 CLI 参数后必须同步更新 README 用法说明',
      rationale: '跨会话稳定工作流规范',
    });

    const candidates = workbench.getWorkbenchSnapshot({ hasLlmConfigured: true }).candidates;

    const l3Cand = candidates.find((c) => c.rawSignalFingerprint === 'corr:console_log');
    expect(l3Cand).toBeDefined();
    expect(l3Cand?.exportKind).toBe('l3_hook');

    const l1Cand = candidates.find((c) => c.rawSignalFingerprint === 'corr:readme_sync');
    expect(l1Cand).toBeDefined();
    expect(l1Cand?.exportKind).toBe('l1_rule');

    expect(candidates.some((c) => c.rawSignalFingerprint === 'corr:chatter')).toBe(false);
  });

  it('4. blocks global L1 candidates overlapping L0 efficiency playbooks and retires global AGENTS.md dirty writes', async () => {
    expect(overlapsL0EfficiencyPlaybook('小活别建清单')).toBe(true);
    expect(overlapsL0EfficiencyPlaybook('1~2 文件小改直接原地完成，不建清单不派子代理')).toBe(true);
    expect(overlapsL0EfficiencyPlaybook('多文件跨模块任务先建 3~8 步清单')).toBe(true);
    expect(overlapsL0EfficiencyPlaybook('并发子代理必须按文件所有权互斥拆分')).toBe(true);
    expect(overlapsL0EfficiencyPlaybook('改完代码先跑定向单测再跑全量回归')).toBe(true);
    expect(overlapsL0EfficiencyPlaybook('TypeScript ESM 相对导入必须保留 .js 后缀')).toBe(false);

    const home = await makeTempDir('vigil-l0gate-');
    const smartflowDir = path.join(home, '.smartflow');
    await mkdir(smartflowDir, { recursive: true });
    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    const now = Date.now();

    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, NULL, ?, 'global_stage', 'human_sop', 'global', ?, ?, 'GLOBAL_AGENTS_MD', ?, 0.92, ?, ?)`,
    );

    // Overlapping L0 global rule -> should be filtered out
    for (const [idx, sid] of ['s1', 's2'].entries()) {
      insertVerdict.run(
        `ep-l0-${idx}`,
        sid,
        `t-${idx}`,
        '小活别建清单',
        '小活别建清单，直接改完即可',
        '小活别建清单，直接改完即可',
        JSON.stringify({
          episodeId: `ep-l0-${idx}`,
          sessionId: sid,
          timestamp: now,
          userText: '小活别建清单',
        }),
        now,
      );
    }

    // Legitimate non-L0 global rule -> should survive and only target ~/.vigil/handbook/rules/
    for (const [idx, sid] of ['s1', 's2'].entries()) {
      insertVerdict.run(
        `ep-legit-${idx}`,
        sid,
        `t2-${idx}`,
        'ESM 相对路径带 .js 后缀',
        '所有 TypeScript ESM 相对路径导入必须显式带 .js 后缀',
        '所有 TypeScript ESM 相对路径导入必须显式带 .js 后缀',
        JSON.stringify({
          episodeId: `ep-legit-${idx}`,
          sessionId: sid,
          timestamp: now,
          userText: '相对路径导入必须带 .js 后缀',
        }),
        now,
      );
    }
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const candidates = workbench.listCandidates();
    expect(candidates.some((c) => c.title.includes('小活别建清单'))).toBe(false);

    const legit = candidates.find((c) => c.title.includes('.js'));
    expect(legit).toBeDefined();
    expect(legit?.targetOptions?.map((o) => o.id)).toEqual(['vigil:handbook:global']);
    expect(legit?.targetPath).toContain(`${path.sep}.vigil${path.sep}handbook${path.sep}rules${path.sep}`);
    expect(existsSync(path.join(home, '.pi', 'agent', 'AGENTS.md'))).toBe(false);
  });

  it('5. distributes & uninstalls L1 handbook and L2 executable skill symlinks for Pi, Codex, and DSH when host roots exist', async () => {
    const home = await makeTempDir('vigil-hosts-');
    await mkdir(path.join(home, '.pi', 'agent'), { recursive: true });
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await mkdir(path.join(home, '.dsh'), { recursive: true });
    // Intentionally do NOT create ~/.workbuddy to ensure conditional creation

    const handbookStore = new FsHandbookStore({ homeDir: home });
    await handbookStore.upsertRule({
      id: 'rule-multi-host',
      title: '多宿主统一规范',
      body: '修改核心代码后执行 npm run typecheck',
      scope: 'global',
      topic: 'workflow',
      origin: 'test',
    });

    const piHandbookLink = path.join(home, '.pi', 'agent', 'skills', 'vigil-handbook');
    const codexHandbookLink = path.join(home, '.codex', 'skills', 'vigil-handbook');
    const dshHandbookLink = path.join(home, '.dsh', 'skills', 'vigil-handbook');
    expect(lstatSync(piHandbookLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(codexHandbookLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(dshHandbookLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(piHandbookLink)).toBe(vigilHandbookDir({ homeDir: home }));
    expect(existsSync(path.join(home, '.workbuddy'))).toBe(false);

    const skillRes = writeExecutableSkillSync(
      {
        slug: 'verify-all',
        assetId: 'asset-verify-all',
        title: '统一校验脚本',
        description: 'Run purity + typecheck',
        projectName: 'agentBuild',
        projectCwd: home,
        steps: ['npm run check:purity', 'npm run typecheck'],
      },
      { homeDir: home },
    );
    expect(skillRes.createdSymlinks).toContain(
      path.join(home, '.pi', 'agent', 'skills', 'vigil-verify-all'),
    );
    expect(skillRes.createdSymlinks).toContain(
      path.join(home, '.codex', 'skills', 'vigil-verify-all'),
    );
    expect(skillRes.createdSymlinks).toContain(
      path.join(home, '.dsh', 'skills', 'vigil-verify-all'),
    );

    const registry = new FsArtifactRegistry({ homeDir: home, handbookStore });
    const snapshot = await registry.inspectSnapshot();
    const piItem = snapshot.items.find((i) => i.id === 'skill-link:pi');
    const codexItem = snapshot.items.find((i) => i.id === 'skill-link:codex');
    const dshItem = snapshot.items.find((i) => i.id === 'skill-link:dsh');
    const l2Item = snapshot.items.find((i) => i.id === 'managed-skill:verify-all');

    expect(piItem?.title).toContain('L1 规范手册');
    expect(codexItem?.title).toContain('L1 规范手册');
    expect(dshItem?.title).toContain('L1 规范手册');
    expect(l2Item?.title).toContain('L2 可执行脚本');
    expect(l2Item?.origin).toBe('沉淀工坊 · 可执行脚本');

    // Uninstall single pi skill-link cleanly
    const singleRes = await registry.uninstallById('skill-link:pi');
    expect(singleRes.ok).toBe(true);
    expect(existsSync(piHandbookLink)).toBe(false);
    expect(existsSync(codexHandbookLink)).toBe(true);

    // Uninstall all external cleans up remaining codex/dsh handbook & executable skill symlinks
    const allRes = await registry.uninstallAll('external_only');
    expect(allRes.ok).toBe(true);
    expect(existsSync(codexHandbookLink)).toBe(false);
    expect(existsSync(dshHandbookLink)).toBe(false);
    expect(existsSync(path.join(home, '.pi', 'agent', 'skills', 'vigil-verify-all'))).toBe(false);
    expect(existsSync(path.join(home, '.codex', 'skills', 'vigil-verify-all'))).toBe(false);
    expect(existsSync(path.join(home, '.dsh', 'skills', 'vigil-verify-all'))).toBe(false);
  });

  it('6. records L3 policy_hits across hooks and remains fail-open when db dir is missing', async () => {
    const tmp = await makeTempDir('vigil-policy-hits-');
    const dbPath = path.join(tmp, 'trace.db');
    const repoDir = path.join(tmp, 'repo-x');
    await mkdir(repoDir, { recursive: true });

    // Direct call + fail-open check on non-existent directory
    expect(() =>
      recordPolicyHitBestEffort(
        {
          agent: 'claude-code',
          ruleId: 'r-missing',
          ruleKind: 'command_guard',
          decision: 'deny',
        },
        path.join(tmp, 'non-existent-subdir', 'trace.db'),
      ),
    ).not.toThrow();
    expect(existsSync(path.join(tmp, 'non-existent-subdir'))).toBe(false);

    const policy = {
      version: 1,
      commandGuards: [
        {
          id: 'guard-no-reset',
          pattern: '\\bgit\\s+reset\\s+--hard\\b',
          action: 'deny' as const,
          reason: '禁止硬重置',
          assetId: 'asset-guard-reset',
        },
        {
          id: 'guard-confirm-push',
          pattern: '\\bgit\\s+push\\b',
          action: 'confirm' as const,
          reason: '推送需确认',
          assetId: 'asset-guard-push',
        },
      ],
      codeRules: [
        {
          id: 'code-no-log-warn',
          files: ['**/*.ts'],
          forbidPattern: '\\blog\\.warn\\s*\\(',
          severity: 'red' as const,
          reason: '禁止 log.warn',
          assetId: 'asset-code-warn',
        },
      ],
      deliveryContracts: [],
    };

    // 1) policy-pretool-guard direct deny
    const pretoolRes = evaluateFileMutationPreToolGuard({
      cwd: repoDir,
      toolName: 'write_file',
      toolInput: { file_path: 'src/a.ts', content: 'log.warn("oops");' },
      agent: 'claude-code',
      dbPath,
      policy,
    });
    expect(pretoolRes.decision).toBe('deny');

    // 2) claude-hook command deny
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-claude',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git reset --hard HEAD~1' },
      },
      { policy, policyDbPath: dbPath, sendBeacon: async () => true },
    );

    // 3) dsh-hook command confirm
    await handleDshHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-dsh',
        cwd: repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
      },
      {
        policy,
        policyDbPath: dbPath,
        sendBeacon: async () => true,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'fallback_native' }),
      },
    );

    // 4) codex-hook command deny
    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's-codex',
        cwd: repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'git reset --hard'] },
      },
      { policy, policyDbPath: dbPath, sendBeacon: async () => true },
    );

    // 5) copilot-hook code deny
    await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 's-copilot',
        cwd: repoDir,
        toolName: 'edit_file',
        toolArgs: { filePath: 'src/b.ts', new_string: 'log.warn("bad");' },
      },
      { policy, policyDbPath: dbPath, sendBeacon: async () => true },
    );

    // 6) agy-hook command deny
    await handleAgyPreToolUse(
      {
        toolName: 'run_command',
        args: { CommandLine: 'git reset --hard', Cwd: repoDir },
      },
      { policy, policyDbPath: dbPath },
    );

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT agent, rule_id, rule_kind, decision, asset_id FROM policy_hits ORDER BY timestamp ASC')
      .all() as Array<{
      agent: string;
      rule_id: string;
      rule_kind: string;
      decision: string;
      asset_id: string | null;
    }>;
    db.close();

    expect(rows.length).toBe(6);
    expect(rows.some((r) => r.agent === 'claude-code' && r.rule_kind === 'code_rule' && r.decision === 'deny' && r.asset_id === 'asset-code-warn')).toBe(true);
    expect(rows.some((r) => r.agent === 'claude-code' && r.rule_kind === 'command_guard' && r.decision === 'deny' && r.asset_id === 'asset-guard-reset')).toBe(true);
    expect(rows.some((r) => r.agent === 'dsh' && r.rule_kind === 'command_guard' && r.decision === 'confirm' && r.asset_id === 'asset-guard-push')).toBe(true);
    expect(rows.some((r) => r.agent === 'codex' && r.rule_kind === 'command_guard' && r.decision === 'deny')).toBe(true);
    expect(rows.some((r) => r.agent === 'copilot' && r.rule_kind === 'code_rule' && r.decision === 'deny')).toBe(true);
    expect(rows.some((r) => r.agent === 'antigravity' && r.rule_kind === 'command_guard' && r.decision === 'deny')).toBe(true);
  });

  it('7. pushes down buildAutoDeliveryContractCandidates aggregation into SQL GROUP BY', async () => {
    const home = await makeTempDir('vigil-sql-pushdown-');
    const smartflowDir = path.join(home, '.smartflow');
    const repoDir = path.join(home, 'work', 'fast-repo');
    await mkdir(smartflowDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      path.join(smartflowDir, 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    createTraceSchema(db);
    const now = Date.now();

    const insertSession = db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertInv = db.prepare(
      `INSERT INTO tool_invocations
       (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, is_error, exit_code)
       VALUES (?, ?, 't1', 1, ?, 'bash', 'Bash', 'command_exec', ?, ?, 0, 0)`,
    );

    for (let i = 1; i <= 5; i++) {
      const sid = `s-${i}`;
      insertSession.run(sid, 'claude-code', 'fast-repo', repoDir, now - 10_000, now);
      insertInv.run(`inv-${i}`, sid, now - i * 100, 'npm run typecheck', 'npm run typecheck');
    }
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    workbench.updateDistillPolicy({ autoDeliveryContractsEnabled: true });
    const candidates = workbench.listCandidates();
    const contract = candidates.find((c) => c.title.includes('自动交付契约'));
    expect(contract).toBeDefined();
    expect(contract?.distinctSessionCount).toBe(5);
    expect(contract?.hitCount).toBe(5);
    expect(contract?.projectKey).toBe('fast-repo');
    expect(contract?.draftContent).toContain('npm run typecheck');
  });
});
