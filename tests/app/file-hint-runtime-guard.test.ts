import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { upsertProjectFileHintSync } from '../../src/adapters/managed-artifacts/fs-file-hint-store.js';
import {
  consumeStagedFileHints,
  evaluateFileHintPreToolGuard,
  extractTargetRelativePaths,
  isFileHintEligibleToolName,
  stageFileHintForNextModelCall,
} from '../../src/app/file-hint-runtime-guard.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-file-hint-guard-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env['VIGIL_RUNTIME_GUARDRAIL_HINTS'];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

interface TestEnv {
  readonly root: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly smartflowDir: string;
  readonly dbPath: string;
}

async function setupEnvWithHints(): Promise<TestEnv> {
  const root = await makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'guard-state');
  const smartflowDir = path.join(root, 'smartflow');
  const dbPath = path.join(smartflowDir, 'trace.db');

  await mkdir(homeDir, { recursive: true });
  await mkdir(path.join(repoDir, 'src', 'app'), { recursive: true });
  await mkdir(path.join(repoDir, 'src', 'domain'), { recursive: true });
  await mkdir(smartflowDir, { recursive: true });

  await writeFile(path.join(repoDir, 'src', 'app', 'payment.ts'), 'export const p = 1;\n');
  await writeFile(path.join(repoDir, 'src', 'domain', 'ledger.ts'), 'export const l = 1;\n');

  upsertProjectFileHintSync(
    repoDir,
    {
      id: 'rule-payment-idempotency',
      assetId: 'asset-hint-payment',
      title: '支付幂等键不可省略',
      category: 'engineering_redline',
      files: ['src/app/payment.ts'],
      reminder: '修改支付逻辑前必须校验 idempotencyKey 是否透传到网关层。',
      antiPattern: '直接用订单号充当幂等键',
      enabled: true,
      createdAt: 1000,
      updatedAt: 2000,
    },
    { homeDir },
  );

  upsertProjectFileHintSync(
    repoDir,
    {
      id: 'rule-domain-purity',
      assetId: 'asset-hint-purity',
      title: '领域层禁止 Node I/O',
      category: 'handbook_rule',
      files: ['src/domain/**'],
      reminder: 'src/domain 下禁止引入 node:fs 或外部 adapters。',
      enabled: true,
      createdAt: 1000,
      updatedAt: 1500,
    },
    { homeDir },
  );

  return { root, homeDir, repoDir, stateDir, smartflowDir, dbPath };
}

function readPolicyHits(dbPath: string): Array<{
  readonly rule_id: string;
  readonly rule_kind: string;
  readonly decision: string;
  readonly agent: string;
  readonly project_key: string | null;
  readonly tool_name: string | null;
  readonly target: string | null;
  readonly asset_id: string | null;
}> {
  if (!existsSync(dbPath)) {
    return [];
  }
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare(
        'SELECT rule_id, rule_kind, decision, agent, project_key, tool_name, target, asset_id FROM policy_hits ORDER BY timestamp ASC',
      )
      .all() as Array<{
      readonly rule_id: string;
      readonly rule_kind: string;
      readonly decision: string;
      readonly agent: string;
      readonly project_key: string | null;
      readonly tool_name: string | null;
      readonly target: string | null;
      readonly asset_id: string | null;
    }>;
  } finally {
    db.close();
  }
}

describe('file-hint-runtime-guard', () => {
  it('正确识别读文件与改文件工具类型', () => {
    expect(isFileHintEligibleToolName('read')).toBe(true);
    expect(isFileHintEligibleToolName('read_file')).toBe(true);
    expect(isFileHintEligibleToolName('view_file')).toBe(true);
    expect(isFileHintEligibleToolName('open_file')).toBe(true);
    expect(isFileHintEligibleToolName('read_slices')).toBe(true);
    expect(isFileHintEligibleToolName('quick_outline')).toBe(true);
    expect(isFileHintEligibleToolName('mcp_agy-fast_fast_read_slices')).toBe(true);
    expect(isFileHintEligibleToolName('mcp_agy-fast_fast_quick_outline')).toBe(true);
    expect(isFileHintEligibleToolName('edit_file')).toBe(true);
    expect(isFileHintEligibleToolName('write_file')).toBe(true);
    expect(isFileHintEligibleToolName('apply_patch')).toBe(true);
    expect(isFileHintEligibleToolName('mcp_agy-fast_fast_apply_edits')).toBe(true);
    expect(isFileHintEligibleToolName('bash')).toBe(false);
    expect(isFileHintEligibleToolName('run_command')).toBe(false);
  });

  it('从多形态工具入参提取项目内相对路径并拒绝外部逃逸与越界软链接', async () => {
    const env = await setupEnvWithHints();
    const outsideFile = path.join(env.root, 'outside-secret.ts');
    await writeFile(outsideFile, 'export const secret = 1;\n');
    const escapeLink = path.join(env.repoDir, 'src', 'escape-link.ts');
    await symlink(outsideFile, escapeLink);

    expect(
      extractTargetRelativePaths(
        env.repoDir,
        'mcp_agy-fast_fast_read_slices',
        JSON.stringify({
          outlines: ['src/domain/ledger.ts'],
          slices: [{ path: './src/app/payment.ts' }],
          lineRanges: ['src/app/payment.ts:10-20', 'src/domain/ledger.ts#L10'],
        }),
        ['./src/override.ts', '../outside-secret.ts', outsideFile, escapeLink],
      ),
    ).toEqual(['src/override.ts', 'src/domain/ledger.ts', 'src/app/payment.ts']);

    expect(
      extractTargetRelativePaths(env.repoDir, 'mcp_agy-fast_fast_apply_edits', {
        edits: [{ path: path.join(env.repoDir, 'src', 'app', 'payment.ts') }],
      }),
    ).toEqual(['src/app/payment.ts']);

    expect(
      extractTargetRelativePaths(env.repoDir, 'apply_patch', {
        input: [
          '*** Begin Patch',
          '*** Update File: src/app/payment.ts',
          '*** Add File: src/domain/new-rule.ts',
          '*** Update File: ../escape.ts',
          '*** End Patch',
        ].join('\n'),
      }),
    ).toEqual(['src/app/payment.ts', 'src/domain/new-rule.ts']);
  });

  it('读文件（read_file / mcp_agy-fast_fast_read_slices）与改文件（edit_file / mcp_agy-fast_fast_apply_edits）均精准命中', async () => {
    const env = await setupEnvWithHints();

    const r1 = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-read-1',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { Path: path.join(env.repoDir, 'src', 'app', 'payment.ts') },
      nowMs: 1_000_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(r1.matched).toBe(true);
    expect(r1.matchedRules.map((m) => m.rule.id)).toEqual(['rule-payment-idempotency']);
    expect(r1.additionalContext).toContain('支付幂等键不可省略');
    expect(r1.additionalContext).toContain('payment.ts');

    const r2 = evaluateFileHintPreToolGuard({
      agent: 'antigravity',
      sessionId: 'sess-read-slices',
      cwd: env.repoDir,
      toolName: 'mcp_agy-fast_fast_read_slices',
      toolInput: { lineRanges: ['src/domain/ledger.ts:1-40'] },
      nowMs: 1_001_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(r2.matched).toBe(true);
    expect(r2.matchedRules.map((m) => m.rule.id)).toEqual(['rule-domain-purity']);
    expect(r2.additionalContext).toContain('领域层禁止 Node I/O');

    const w1 = evaluateFileHintPreToolGuard({
      agent: 'codex',
      sessionId: 'sess-edit-1',
      cwd: env.repoDir,
      toolName: 'edit_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 1_002_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(w1.matched).toBe(true);
    expect(w1.matchedRules.map((m) => m.rule.id)).toEqual(['rule-payment-idempotency']);

    const w2 = evaluateFileHintPreToolGuard({
      agent: 'antigravity',
      sessionId: 'sess-apply-edits',
      cwd: env.repoDir,
      toolName: 'mcp_agy-fast_fast_apply_edits',
      toolInput: { edits: [{ path: 'src/domain/ledger.ts' }] },
      nowMs: 1_003_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(w2.matched).toBe(true);
    expect(w2.matchedRules.map((m) => m.rule.id)).toEqual(['rule-domain-purity']);

    const hits = readPolicyHits(env.dbPath);
    expect(hits).toHaveLength(4);
    expect(hits[0]).toMatchObject({
      rule_id: 'file-hint:rule-payment-idempotency',
      rule_kind: 'file_hint',
      decision: 'warn',
      agent: 'claude-code',
      project_key: 'repo',
      target: 'src/app/payment.ts',
      asset_id: 'asset-hint-payment',
    });
    expect(hits[3]).toMatchObject({
      rule_id: 'file-hint:rule-domain-purity',
      rule_kind: 'file_hint',
      decision: 'warn',
      agent: 'antigravity',
      target: 'src/domain/ledger.ts',
      asset_id: 'asset-hint-purity',
    });
  });

  it('同一会话先 read_file 命中一次后，紧接着 edit_file 同一文件绝不重复提醒；不同会话独立提醒', async () => {
    const env = await setupEnvWithHints();

    const first = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-dedup',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 2_000_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(first.matched).toBe(true);

    const secondSameSession = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-dedup',
      cwd: env.repoDir,
      toolName: 'edit_file',
      toolInput: { file_path: path.join(env.repoDir, 'src', 'app', 'payment.ts') },
      nowMs: 2_005_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(secondSameSession).toEqual({ matched: false, matchedRules: [] });

    const otherSession = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-other',
      cwd: env.repoDir,
      toolName: 'edit_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 2_010_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(otherSession.matched).toBe(true);
    expect(otherSession.matchedRules.map((m) => m.rule.id)).toEqual([
      'rule-payment-idempotency',
    ]);

    // 4 小时 TTL 过期后重置去重
    const afterTtl = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-dedup',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 2_000_000 + 4 * 60 * 60 * 1000 + 1,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(afterTtl.matched).toBe(true);

    expect(readPolicyHits(env.dbPath)).toHaveLength(3);
  });

  it('尊重 runtimeGuardrailHintsEnabled、环境变量与 enabledOverride 开关，并保持 VITEST 隔离', async () => {
    const env = await setupEnvWithHints();
    const agentPulseDir = path.join(env.homeDir, '.agentpulse');
    await mkdir(agentPulseDir, { recursive: true });
    const guardConfigPath = path.join(agentPulseDir, 'guard-config.json');

    await writeFile(
      guardConfigPath,
      JSON.stringify({ runtimeGuardrailHintsEnabled: false }),
    );

    const disabledByConfig = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-cfg-off',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 3_000_000,
      homeDir: env.homeDir,
      guardConfigPath,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(disabledByConfig).toEqual({ matched: false, matchedRules: [] });

    const stagedWhenDisabled = stageFileHintForNextModelCall({
      agent: 'antigravity',
      sessionId: 'sess-cfg-off',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 3_001_000,
      homeDir: env.homeDir,
      guardConfigPath,
      guardStateDir: env.stateDir,
    });
    expect(stagedWhenDisabled).toEqual({ staged: false, stagedCount: 0 });

    // enabledOverride 优先于 guard-config.json
    const forcedEnable = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-cfg-off',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 3_002_000,
      homeDir: env.homeDir,
      guardConfigPath,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
      enabledOverride: true,
    });
    expect(forcedEnable.matched).toBe(true);

    // 环境变量关闭
    await writeFile(
      guardConfigPath,
      JSON.stringify({ runtimeGuardrailHintsEnabled: true }),
    );
    process.env['VIGIL_RUNTIME_GUARDRAIL_HINTS'] = '0';
    const disabledByEnv = evaluateFileHintPreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-env-off',
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 3_003_000,
      homeDir: env.homeDir,
      guardConfigPath,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(disabledByEnv).toEqual({ matched: false, matchedRules: [] });

    // VITEST 隔离：未传 homeDir / vigilRoot / guardStateDir 时静默未命中
    delete process.env['VIGIL_RUNTIME_GUARDRAIL_HINTS'];
    expect(
      evaluateFileHintPreToolGuard({
        agent: 'claude-code',
        sessionId: 'sess-isolated',
        cwd: env.repoDir,
        toolName: 'read_file',
        toolInput: { file_path: 'src/app/payment.ts' },
      }),
    ).toEqual({ matched: false, matchedRules: [] });
  });

  it('Antigravity 两段式接力：stage 暂存（不写 policy_hits）-> 首次 consume 吐出并写审计 -> 二次 consume 为空', async () => {
    const env = await setupEnvWithHints();
    const sessionId = 'agy-sess-relay-1';
    const digest = createHash('sha256').update(sessionId).digest('hex');
    const ledgerPath = path.join(env.stateDir, 'file-hints', `${digest}.json`);

    // 0. 尚未有台账文件时，consumeStagedFileHints 立即返回空
    expect(
      consumeStagedFileHints({
        agent: 'antigravity',
        sessionId,
        cwd: env.repoDir,
        nowMs: 4_000_000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      }),
    ).toEqual({ hasHints: false, deliveredCount: 0 });

    // 1. 未命中任何规则的 stage：0 写盘
    expect(
      stageFileHintForNextModelCall({
        agent: 'antigravity',
        sessionId,
        cwd: env.repoDir,
        toolName: 'read_file',
        toolInput: { Path: 'README.md' },
        nowMs: 4_001_000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
      }),
    ).toEqual({ staged: false, stagedCount: 0 });
    expect(existsSync(ledgerPath)).toBe(false);

    // 2. 命中规则时暂存，且此时不写 policy_hits
    const staged1 = stageFileHintForNextModelCall({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      toolName: 'mcp_agy-fast_fast_read_slices',
      toolInput: { lineRanges: ['src/app/payment.ts:1-20'] },
      nowMs: 4_002_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(staged1).toEqual({ staged: true, stagedCount: 1 });
    expect(existsSync(ledgerPath)).toBe(true);
    expect(readPolicyHits(env.dbPath)).toHaveLength(0);

    // 3. 同一规则仍在 pendingNotes 中，再次 stage 不重复暂存
    const stagedDup = stageFileHintForNextModelCall({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      toolName: 'mcp_agy-fast_fast_apply_edits',
      toolInput: { edits: [{ path: 'src/app/payment.ts' }] },
      nowMs: 4_003_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(stagedDup).toEqual({ staged: false, stagedCount: 0 });

    // 4. 首次 consume 消费：返回 systemMessage (<= 640 字符) 并写入 policy_hits
    const consumed1 = consumeStagedFileHints({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      nowMs: 4_004_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(consumed1.hasHints).toBe(true);
    expect(consumed1.deliveredCount).toBe(1);
    expect(consumed1.systemMessage).toContain('支付幂等键不可省略');
    expect(consumed1.systemMessage!.length).toBeLessThanOrEqual(640);

    const hitsAfterConsume = readPolicyHits(env.dbPath);
    expect(hitsAfterConsume).toHaveLength(1);
    expect(hitsAfterConsume[0]).toMatchObject({
      rule_id: 'file-hint:rule-payment-idempotency',
      rule_kind: 'file_hint',
      decision: 'warn',
      agent: 'antigravity',
      project_key: 'repo',
      tool_name: 'mcp_agy-fast_fast_read_slices',
      target: 'src/app/payment.ts',
      asset_id: 'asset-hint-payment',
    });

    // 5. 第二次 consume 返回 hasHints: false
    const consumed2 = consumeStagedFileHints({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      nowMs: 4_005_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(consumed2).toEqual({ hasHints: false, deliveredCount: 0 });

    // 6. 已投递规则在同一会话后续 stage 也不再触发
    const stageAfterDeliver = stageFileHintForNextModelCall({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      toolName: 'edit_file',
      toolInput: { file_path: 'src/app/payment.ts' },
      nowMs: 4_006_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    expect(stageAfterDeliver).toEqual({ staged: false, stagedCount: 0 });

    // 7. 暂存超过 5 分钟过期后不注入模型
    const stagedDomain = stageFileHintForNextModelCall({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      toolName: 'read_file',
      toolInput: { Path: 'src/domain/ledger.ts' },
      nowMs: 4_010_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    expect(stagedDomain).toEqual({ staged: true, stagedCount: 1 });

    const expiredConsume = consumeStagedFileHints({
      agent: 'antigravity',
      sessionId,
      cwd: env.repoDir,
      nowMs: 4_010_000 + 5 * 60 * 1000 + 1,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(expiredConsume).toEqual({ hasHints: false, deliveredCount: 0 });
    expect(readPolicyHits(env.dbPath)).toHaveLength(1);
  });
});
