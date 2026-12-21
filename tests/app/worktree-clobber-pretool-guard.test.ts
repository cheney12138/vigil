import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { runUnifiedPreToolPipeline } from '../../src/app/hooks/unified-hook-pipeline.js';
import {
  evaluateWorktreeClobberPreToolGuard,
  readActivePeerMutatedFilesForCwdSync,
  writeActivePeerMutationsCacheSync,
} from '../../src/app/worktree-clobber-pretool-guard.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-worktree-clobber-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('active-peers.json 缓存读写与 TTL / session 隔离', () => {
  it('原子写入并同步读取活跃同伴文件（排除本会话、过滤 5 分钟过期条目、对齐相对路径）', async () => {
    const dir = await makeTempDir();
    const guardStateDir = path.join(dir, 'guard-state');
    const repoDir = path.join(dir, 'repo');
    const subDir = path.join(repoDir, 'packages', 'core');
    const now = 1_700_000_000_000;

    writeActivePeerMutationsCacheSync(
      [
        {
          sessionId: 'sess-self',
          cwd: repoDir,
          mutatedFiles: ['src/mine.ts'],
          updatedAt: now - 5_000,
        },
        {
          sessionId: 'sess-peer-active',
          cwd: repoDir,
          mutatedFiles: ['packages/core/src/index.ts', path.join(repoDir, 'src/shared.ts')],
          updatedAt: now - 10_000,
        },
        {
          sessionId: 'sess-peer-expired',
          cwd: repoDir,
          mutatedFiles: ['src/stale.ts'],
          updatedAt: now - 6 * 60 * 1000,
        },
        {
          sessionId: 'sess-other-repo',
          cwd: path.join(dir, 'another-repo'),
          mutatedFiles: ['src/other.ts'],
          updatedAt: now - 2_000,
        },
      ],
      { guardStateDir, nowMs: now },
    );

    const rootPeers = readActivePeerMutatedFilesForCwdSync(repoDir, 'sess-self', {
      guardStateDir,
      nowMs: now,
    });
    expect(rootPeers).toEqual(['packages/core/src/index.ts', 'src/shared.ts']);

    const subPeers = readActivePeerMutatedFilesForCwdSync(subDir, 'sess-self', {
      guardStateDir,
      nowMs: now,
    });
    expect(subPeers).toContain('src/index.ts');

    // 畸形缓存文件严格 fail-open
    await writeFile(path.join(guardStateDir, 'active-peers.json'), '{bad-json', 'utf8');
    expect(
      readActivePeerMutatedFilesForCwdSync(repoDir, 'sess-self', { guardStateDir, nowMs: now }),
    ).toEqual([]);
  });
});

describe('evaluateWorktreeClobberPreToolGuard — 并发踩踏与未跟踪敏感文件保护', () => {
  it('拦截会覆盖活跃同伴改动的 git checkout -- / git restore 与盲扫 git add，放行 git restore --staged 与自身文件', async () => {
    const dir = await makeTempDir();
    const guardStateDir = path.join(dir, 'guard-state');
    const dbPath = path.join(dir, 'trace.db');
    const repoDir = path.join(dir, 'repo');
    await mkdir(repoDir, { recursive: true });
    const now = 1_700_000_000_000;

    writeActivePeerMutationsCacheSync(
      [
        {
          sessionId: 'peer-1',
          cwd: repoDir,
          mutatedFiles: ['src/peer-file.ts'],
          updatedAt: now - 2_000,
        },
      ],
      { guardStateDir, nowMs: now },
    );

    const baseInput = {
      agent: 'claude-code',
      sessionId: 'self-1',
      cwd: repoDir,
      toolName: 'Bash',
      guardStateDir,
      policyDbPath: dbPath,
      runtimeGuardrailHintsEnabled: true,
      nowMs: now,
    };

    // 覆盖同伴修改的文件 -> deny
    const checkoutHit = evaluateWorktreeClobberPreToolGuard({
      ...baseInput,
      toolInput: { command: 'git checkout -- src/peer-file.ts' },
    });
    expect(checkoutHit.decision).toBe('deny');
    expect(checkoutHit.ruleId).toBe('worktree_clobber_guard');

    const restoreHit = evaluateWorktreeClobberPreToolGuard({
      ...baseInput,
      toolInput: { command: 'git restore src/peer-file.ts' },
    });
    expect(restoreHit.decision).toBe('deny');

    // 仅取消暂存 --staged 不覆盖工作区 -> allow
    expect(
      evaluateWorktreeClobberPreToolGuard({
        ...baseInput,
        toolInput: { command: 'git restore --staged src/peer-file.ts' },
      }).decision,
    ).toBe('allow');

    // 有同伴活跃修改时禁止盲扫 git add -A / git add .
    const blindAddHit = evaluateWorktreeClobberPreToolGuard({
      ...baseInput,
      toolInput: { command: 'git add -A' },
    });
    expect(blindAddHit.decision).toBe('deny');
    expect(blindAddHit.ruleId).toBe('worktree_clobber_guard');

    // 精确暂存自己的文件放行
    expect(
      evaluateWorktreeClobberPreToolGuard({
        ...baseInput,
        toolInput: { command: 'git add src/my-file.ts' },
      }).decision,
    ).toBe('allow');

    // 开关关闭时放行
    expect(
      evaluateWorktreeClobberPreToolGuard({
        ...baseInput,
        runtimeGuardrailHintsEnabled: false,
        toolInput: { command: 'git add -A' },
      }).decision,
    ).toBe('allow');

    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare('SELECT agent, rule_id, rule_kind, decision FROM policy_hits')
        .all() as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThanOrEqual(3);
      expect(rows[0]).toMatchObject({
        agent: 'claude-code',
        rule_id: 'worktree_clobber_guard',
        rule_kind: 'efficiency_guard',
        decision: 'deny',
      });
    } finally {
      db.close();
    }
  });

  it('无同伴活跃修改时，若工作区存在未跟踪 .env / *.key，拦截盲扫 git add .；仅普通或 .env.example 文件时放行', async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, 'git-repo');
    const guardStateDir = path.join(dir, 'guard-state');
    await mkdir(repoDir, { recursive: true });

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    await writeFile(path.join(repoDir, '.env.example'), 'API_KEY=example\n', 'utf8');
    await writeFile(path.join(repoDir, 'new-feature.ts'), 'export const a = 1;\n', 'utf8');

    // 仅有 .env.example 和普通源码 -> allow
    expect(
      evaluateWorktreeClobberPreToolGuard({
        agent: 'codex',
        sessionId: 'self-2',
        cwd: repoDir,
        toolName: 'shell_command',
        toolInput: { command: 'git add .' },
        guardStateDir,
        runtimeGuardrailHintsEnabled: true,
      }).decision,
    ).toBe('allow');

    // 新增未跟踪真实 .env -> deny
    await writeFile(path.join(repoDir, '.env'), 'OPENAI_API_KEY=secret\n', 'utf8');
    const envBlocked = evaluateWorktreeClobberPreToolGuard({
      agent: 'codex',
      sessionId: 'self-2',
      cwd: repoDir,
      toolName: 'shell_command',
      toolInput: { command: 'git add .' },
      guardStateDir,
      runtimeGuardrailHintsEnabled: true,
    });
    expect(envBlocked.decision).toBe('deny');
    expect(envBlocked.ruleId).toBe('worktree_clobber_guard');

    // 通过 runUnifiedPreToolPipeline 端到端返回 denySource: 'worktree_clobber'
    const emptyPolicy: AgentPulsePolicy = { version: 1, commandGuards: [], codeRules: [] };
    const pipelineRes = runUnifiedPreToolPipeline({
      agent: 'codex',
      cwd: repoDir,
      sessionId: 'self-2',
      toolName: 'shell_command',
      toolInput: { command: 'git add -A' },
      command: 'git add -A',
      guardStateDir,
      policy: emptyPolicy,
      runtimeGuardrailHintsEnabled: true,
    });
    expect(pipelineRes.decision).toBe('deny');
    expect(pipelineRes.denySource).toBe('worktree_clobber');
    expect(pipelineRes.denyRuleId).toBe('worktree_clobber_guard');
  });
});
