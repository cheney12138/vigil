import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonlUsageLedger } from '../src/adapters/diagnoser/usage-ledger.js';
import { writeExecutableSkillSync } from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { upsertProjectFileHintSync } from '../src/adapters/managed-artifacts/fs-file-hint-store.js';
import {
  consumeStagedFileHints,
  stageFileHintForNextModelCall,
} from '../src/app/file-hint-runtime-guard.js';
import {
  evaluateSkillRuntimePreToolGuard,
  readSkillRuntimeMutatedPaths,
  recordSkillRuntimeFileMutation,
  recordSkillRuntimeToolOutcome,
} from '../src/app/skill-runtime-guard.js';
import { evaluateDistilledActiveRule } from '../src/domain/distillation/index.js';
import type { LlmUsageRecord } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-phase2-obs-conc-'): Promise<string> {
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

function makeUsageRecord(overrides: Partial<LlmUsageRecord> = {}): LlmUsageRecord {
  return {
    ts: 1_760_000_000_000,
    provider: 'deepseek',
    model: 'deepseek-chat',
    sessionId: 'sess-1',
    targetId: 'ep-1',
    reason: 'alert_review',
    outcome: 'remote_call',
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    promptCacheHitTokens: 10,
    latencyMs: 250,
    ...overrides,
  };
}

describe('Phase 2 W2-C: observability, per-entry atomic guard concurrency, and usage-ledger category guarantee', () => {
  describe('1. active-observability: confirm guardAction semantics', () => {
    it('treats overrideAllowCount on guardAction="confirm" as valid confirmation pass (effective, precisionRate=1)', () => {
      const confirmEval = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 5,
        observedSessions: 4,
        guardAction: 'confirm',
        overrideAllowCount: 5,
      });

      expect(confirmEval.status).toBe('effective');
      expect(confirmEval.statusLabel).toBe('生效中');
      expect(confirmEval.recommendation).toBe('keep');
      expect(confirmEval.recommendationLabel).toBe('继续保留');
      expect(confirmEval.precisionRate).toBe(1);
      expect(confirmEval.totalHits).toBe(5);
      expect(confirmEval.verdictReason).toContain('确认放行 5');

      const mixedEval = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 5,
        observedSessions: 4,
        guardAction: 'confirm',
        denyCount: 1,
        overrideAllowCount: 3,
      });
      expect(mixedEval.status).toBe('effective');
      expect(mixedEval.precisionRate).toBe(1);
      expect(mixedEval.totalHits).toBe(4);
      expect(mixedEval.verdictReason).toBe('已命中 4 次（拦停 1 · 确认放行 3）');
    });

    it('still marks guardAction="deny" with overrideAllowCount=5 as noisy, and confirm with overbroadRegex=true as noisy', () => {
      const denyEval = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 5,
        observedSessions: 4,
        guardAction: 'deny',
        overrideAllowCount: 5,
      });

      expect(denyEval.status).toBe('noisy');
      expect(denyEval.statusLabel).toBe('误伤偏多');
      expect(denyEval.recommendation).toBe('narrow');
      expect(denyEval.precisionRate).toBe(0);

      const overbroadConfirmEval = evaluateDistilledActiveRule({
        level: 'L3_HOOK',
        activeDays: 5,
        observedSessions: 4,
        guardAction: 'confirm',
        overrideAllowCount: 5,
        overbroadRegex: true,
      });
      expect(overbroadConfirmEval.status).toBe('noisy');
      expect(overbroadConfirmEval.recommendation).toBe('narrow');
      expect(overbroadConfirmEval.precisionRate).toBe(1);
    });
  });

  describe('2. file-hint-runtime-guard: 8-way parallel staging & zero loss consumption', () => {
    it('preserves all 8 concurrent staged file hints under Promise.all and consumes all 8 without loss', async () => {
      const root = await makeTempDir();
      const homeDir = path.join(root, 'home');
      const repoDir = path.join(root, 'repo');
      const stateDir = path.join(root, 'guard-state');
      const dbPath = path.join(root, 'smartflow', 'trace.db');
      await mkdir(homeDir, { recursive: true });
      await mkdir(path.join(repoDir, 'src'), { recursive: true });
      await mkdir(path.dirname(dbPath), { recursive: true });

      const files: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const relFile = `src/mod-${i}.ts`;
        files.push(relFile);
        await writeFile(path.join(repoDir, relFile), `export const mod${i} = ${i};\n`, 'utf8');
        upsertProjectFileHintSync(
          repoDir,
          {
            id: `rule-mod-${i}`,
            assetId: `asset-mod-${i}`,
            title: `模块${i}避坑规范`,
            category: 'engineering_redline',
            files: [relFile],
            reminder: `修改模块 ${i} 前检查约束-${i}。`,
            enabled: true,
            createdAt: 1000,
            updatedAt: 2000,
          },
          { homeDir },
        );
      }

      const sessionId = 'sess-parallel-hints-8';
      const nowMs = 5_000_000;

      const stageResults = await Promise.all(
        files.map((relFile, idx) =>
          Promise.resolve().then(() =>
            stageFileHintForNextModelCall({
              agent: 'antigravity',
              sessionId,
              cwd: repoDir,
              toolName: 'read_file',
              toolInput: { Path: path.join(repoDir, relFile) },
              nowMs: nowMs + idx,
              homeDir,
              guardStateDir: stateDir,
              policyDbPath: dbPath,
            }),
          ),
        ),
      );

      for (const res of stageResults) {
        expect(res).toEqual({ staged: true, stagedCount: 1 });
      }

      const consumed = consumeStagedFileHints({
        agent: 'antigravity',
        sessionId,
        cwd: repoDir,
        nowMs: nowMs + 100,
        homeDir,
        guardStateDir: stateDir,
        policyDbPath: dbPath,
      });

      expect(consumed.hasHints).toBe(true);
      expect(consumed.deliveredCount).toBe(8);
      for (let i = 0; i < 8; i += 1) {
        expect(consumed.systemMessage).toContain(`模块${i}避坑规范`);
      }

      // Second consume must be empty (all 8 unlinked & recorded in delivered/)
      const consumedAgain = consumeStagedFileHints({
        agent: 'antigravity',
        sessionId,
        cwd: repoDir,
        nowMs: nowMs + 200,
        homeDir,
        guardStateDir: stateDir,
        policyDbPath: dbPath,
      });
      expect(consumedAgain).toEqual({ hasHints: false, deliveredCount: 0 });
    });
  });

  describe('3. skill-runtime-guard: 8-way parallel mutations & gate invalidation lifecycle', () => {
    it('retains all 8 mutated files under Promise.all and enforces fail->block / pass->allow / re-mutate->block', async () => {
      const root = await makeTempDir();
      const homeDir = path.join(root, 'home');
      const repoDir = path.join(root, 'repo');
      const stateDir = path.join(root, 'runtime-guards');
      const dbPath = path.join(root, 'smartflow', 'trace.db');
      await mkdir(homeDir, { recursive: true });
      await mkdir(path.join(repoDir, 'macos'), { recursive: true });
      await mkdir(path.dirname(dbPath), { recursive: true });

      const written = writeExecutableSkillSync(
        {
          slug: 'macos-build',
          assetId: 'asset-skill-macos-build',
          title: 'macOS 构建与测试',
          description: '构建并运行 macOS Swift 包单测',
          projectName: 'repo',
          projectCwd: repoDir,
          fileScopes: ['macos/**'],
          deliveryGateEnabled: true,
          steps: ['swift build --package-path macos'],
        },
        { homeDir },
      );

      const sessionId = 'sess-parallel-skill-8';
      const files = Array.from({ length: 8 }, (_, i) => `macos/File${i}.swift`);

      await Promise.all(
        files.map((filePath) =>
          Promise.resolve().then(() =>
            recordSkillRuntimeFileMutation({
              sessionId,
              cwd: repoDir,
              filePaths: [filePath],
              homeDir,
              guardStateDir: stateDir,
            }),
          ),
        ),
      );

      const mutated = readSkillRuntimeMutatedPaths({
        sessionId,
        cwd: repoDir,
        homeDir,
        guardStateDir: stateDir,
      });
      expect(mutated).toHaveLength(8);
      expect(new Set(mutated)).toEqual(new Set(files));

      // 1) 跑脚本失败 -> 仍拦 git commit
      recordSkillRuntimeToolOutcome({
        sessionId,
        cwd: repoDir,
        toolName: 'Bash',
        toolInput: { command: `bash ${written.scriptPath}` },
        isError: true,
        homeDir,
        guardStateDir: stateDir,
      });
      const blockedAfterFail = evaluateSkillRuntimePreToolGuard({
        agent: 'claude-code',
        sessionId,
        cwd: repoDir,
        toolName: 'Bash',
        toolInput: { command: 'git commit -m "fail"' },
        homeDir,
        guardStateDir: stateDir,
        policyDbPath: dbPath,
      });
      expect(blockedAfterFail.decision).toBe('confirm');
      expect(new Set(blockedAfterFail.matchedFiles)).toEqual(new Set(files));

      // 2) 跑脚本成功 -> 放行 git commit
      recordSkillRuntimeToolOutcome({
        sessionId,
        cwd: repoDir,
        toolName: 'Bash',
        toolInput: { command: `bash ${written.scriptPath}` },
        isError: false,
        homeDir,
        guardStateDir: stateDir,
      });
      const allowedAfterPass = evaluateSkillRuntimePreToolGuard({
        agent: 'claude-code',
        sessionId,
        cwd: repoDir,
        toolName: 'Bash',
        toolInput: { command: 'git commit -m "pass"' },
        homeDir,
        guardStateDir: stateDir,
        policyDbPath: dbPath,
      });
      expect(allowedAfterPass).toEqual({ decision: 'allow' });

      // 3) 再次改文件（哪怕在同一毫秒内） -> 失效重拦
      recordSkillRuntimeFileMutation({
        sessionId,
        cwd: repoDir,
        filePaths: ['macos/Extra.swift'],
        homeDir,
        guardStateDir: stateDir,
      });
      const reBlockedAfterEdit = evaluateSkillRuntimePreToolGuard({
        agent: 'claude-code',
        sessionId,
        cwd: repoDir,
        toolName: 'Bash',
        toolInput: { command: 'git commit -m "re-mutate"' },
        homeDir,
        guardStateDir: stateDir,
        policyDbPath: dbPath,
      });
      expect(reBlockedAfterEdit.decision).toBe('confirm');
      expect(reBlockedAfterEdit.matchedFiles).toContain('macos/Extra.swift');
    });
  });

  describe('4. usage-ledger: category-guaranteed recentRecords', () => {
    it('preserves early project_retrospective records even after 250 high-frequency alert_review calls', async () => {
      const dir = await makeTempDir();
      const ledger = new JsonlUsageLedger({ filePath: path.join(dir, 'usage-ledger.jsonl') });
      const baseTs = 1_760_000_000_000;

      for (let i = 0; i < 3; i += 1) {
        ledger.record(
          makeUsageRecord({
            ts: baseTs + i * 1000,
            targetId: `retro-${i}`,
            reason: 'project_retrospective',
            totalTokens: 3000,
          }),
        );
      }

      for (let i = 0; i < 250; i += 1) {
        ledger.record(
          makeUsageRecord({
            ts: baseTs + 100_000 + i * 1000,
            targetId: `alert-${i}`,
            reason: 'alert_review',
            totalTokens: 120,
          }),
        );
      }

      const snap = ledger.getAuditSnapshot({ nowMs: baseTs + 500_000 });
      const retroRecords = snap.recentRecords.filter(
        (r) => r.reason === 'project_retrospective',
      );
      expect(retroRecords).toHaveLength(3);
      expect(retroRecords.map((r) => r.targetId)).toEqual(['retro-2', 'retro-1', 'retro-0']);

      // Verify overall reverse-timestamp ordering is preserved
      for (let i = 1; i < snap.recentRecords.length; i += 1) {
        expect(snap.recentRecords[i - 1]!.ts).toBeGreaterThanOrEqual(snap.recentRecords[i]!.ts);
      }
    });
  });
});
