import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { DeliveryContractRule } from '@agentpulse/policy';

import { vigilProjectPolicyPath } from '../../src/adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../../src/adapters/policy/fs-policy-loader.js';
import {
  cleanupLegacySkillGateDeliveryContractsSync,
  persistDenyCommandRuleSync,
  removeProjectDeliveryContractSync,
  upsertProjectDeliveryContractSync,
} from '../../src/adapters/policy/fs-policy-writer.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-policy-contract-'): Promise<string> {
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

describe('FsPolicyWriter project delivery contracts', () => {
  it('upsertProjectDeliveryContractSync writes idempotently into ~/.vigil/projects/<slug>/rules.json, preserves existing rules, and loads via loadMergedPolicySync', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-repo-');
    execFileSync('git', ['init', '-q'], { cwd: repoDir });

    // Seed an existing commandGuard and codeRule in private project policy
    const denyRes = persistDenyCommandRuleSync({
      cwd: repoDir,
      pattern: '\\brm\\s+-rf\\s+/',
      reason: '禁止根目录删除',
      homeDir: home,
    });
    expect(denyRes.ok).toBe(true);

    const policyPath = vigilProjectPolicyPath(repoDir, { homeDir: home });
    expect(denyRes.filePath).toBe(policyPath);

    const seededRaw = JSON.parse(await readFile(policyPath, 'utf8')) as Record<string, unknown>;
    seededRaw['codeRules'] = [
      {
        id: 'no-console-log',
        files: ['src/**/*.ts'],
        forbidPattern: 'console\\.log',
        severity: 'amber',
        reason: '避免遗留调试日志',
      },
    ];
    await writeFile(policyPath, `${JSON.stringify(seededRaw, null, 2)}\n`, 'utf8');

    const contractV1: DeliveryContractRule = {
      id: 'skill-gate:swift-verify',
      whenModified: ['macos/**/*.swift'],
      requireVerify: ['swift\\s+test', 'mcak\\s+dev'],
      label: 'macOS Swift 校验门禁',
      verifyHint: 'bash ~/.vigil/skills/swift-verify/scripts/run.sh',
      assetId: 'asset-swift-verify',
      source: 'smartflow',
    };

    const insertRes = upsertProjectDeliveryContractSync({
      projectCwd: repoDir,
      contract: contractV1,
      homeDir: home,
    });
    expect(insertRes.ok).toBe(true);
    expect(insertRes.policyPath).toBe(policyPath);

    // Must never pollute repo working tree
    expect(existsSync(path.join(repoDir, '.agentpulse'))).toBe(false);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' })).toBe('');

    const docAfterInsert = JSON.parse(await readFile(policyPath, 'utf8')) as {
      version: number;
      commandGuards: Array<{ id: string }>;
      codeRules: Array<{ id: string }>;
      deliveryContracts: DeliveryContractRule[];
    };
    expect(docAfterInsert.version).toBe(1);
    expect(docAfterInsert.commandGuards).toHaveLength(1);
    expect(docAfterInsert.codeRules).toHaveLength(1);
    expect(docAfterInsert.codeRules[0]?.id).toBe('no-console-log');
    expect(docAfterInsert.deliveryContracts).toEqual([contractV1]);

    // Add a second distinct contract, then update the first idempotently
    const otherContract: DeliveryContractRule = {
      id: 'skill-gate:ts-verify',
      whenModified: ['src/**/*.ts'],
      requireVerify: ['npm\\s+run\\s+typecheck'],
      label: 'TS 类型检查门禁',
      verifyHint: 'npm run typecheck',
    };
    expect(
      upsertProjectDeliveryContractSync({
        projectCwd: repoDir,
        contract: otherContract,
        homeDir: home,
      }).ok,
    ).toBe(true);

    const contractV2: DeliveryContractRule = {
      ...contractV1,
      requireVerify: ['swift\\s+test'],
      label: 'macOS Swift 单测门禁 (已更新)',
    };
    expect(
      upsertProjectDeliveryContractSync({
        projectCwd: repoDir,
        contract: contractV2,
        homeDir: home,
      }).ok,
    ).toBe(true);

    const merged = loadMergedPolicySync(repoDir, undefined, { homeDir: home });
    expect(merged.commandGuards).toHaveLength(1);
    expect(merged.codeRules).toHaveLength(1);
    expect(merged.deliveryContracts).toHaveLength(2);
    expect(merged.deliveryContracts.find((c) => c.id === 'skill-gate:swift-verify')?.label).toBe(
      'macOS Swift 单测门禁 (已更新)',
    );
    expect(merged.deliveryContracts.find((c) => c.id === 'skill-gate:ts-verify')?.label).toBe(
      'TS 类型检查门禁',
    );
  });

  it('removeProjectDeliveryContractSync handles missing file/id cleanly and removes only the target contract', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-remove-repo-');
    const policyPath = vigilProjectPolicyPath(repoDir, { homeDir: home });

    // Missing file -> ok: true, removed: false
    const missingRes = removeProjectDeliveryContractSync({
      projectCwd: repoDir,
      contractId: 'non-existent',
      homeDir: home,
    });
    expect(missingRes).toEqual({
      ok: true,
      removed: false,
      policyPath,
    });

    persistDenyCommandRuleSync({
      cwd: repoDir,
      pattern: 'git\\s+push\\s+--force',
      reason: '禁止强推',
      homeDir: home,
    });

    upsertProjectDeliveryContractSync({
      projectCwd: repoDir,
      contract: {
        id: 'contract-a',
        whenModified: ['src/**'],
        requireVerify: ['npm\\s+run\\s+typecheck'],
        label: 'Contract A',
        verifyHint: 'npm run typecheck',
      },
      homeDir: home,
    });
    upsertProjectDeliveryContractSync({
      projectCwd: repoDir,
      contract: {
        id: 'contract-b',
        whenModified: ['tests/**'],
        requireVerify: ['npx\\s+vitest\\s+run'],
        label: 'Contract B',
        verifyHint: 'npx vitest run',
      },
      homeDir: home,
    });

    // Removing unknown id -> removed: false
    const missIdRes = removeProjectDeliveryContractSync({
      projectCwd: repoDir,
      contractId: 'contract-unknown',
      homeDir: home,
    });
    expect(missIdRes).toEqual({
      ok: true,
      removed: false,
      policyPath,
    });

    // Remove contract-a -> preserves contract-b and commandGuard
    const removeRes = removeProjectDeliveryContractSync({
      projectCwd: repoDir,
      contractId: 'contract-a',
      homeDir: home,
    });
    expect(removeRes).toEqual({
      ok: true,
      removed: true,
      policyPath,
    });

    const merged = loadMergedPolicySync(repoDir, undefined, { homeDir: home });
    expect(merged.commandGuards).toHaveLength(1);
    expect(merged.deliveryContracts.map((c) => c.id)).toEqual(['contract-b']);
  });

  it('rejects invalid contracts and refuses to overwrite corrupted policy JSON', async () => {
    const home = await makeTempDir('vigil-home-');
    const repoDir = await makeTempDir('vigil-invalid-repo-');
    const policyPath = vigilProjectPolicyPath(repoDir, { homeDir: home });

    const invalidRegexRes = upsertProjectDeliveryContractSync({
      projectCwd: repoDir,
      contract: {
        id: 'bad-regex',
        whenModified: ['src/**'],
        requireVerify: ['[unclosed'],
        label: 'Bad regex',
        verifyHint: 'npm test',
      },
      homeDir: home,
    });
    expect(invalidRegexRes.ok).toBe(false);
    expect(invalidRegexRes.error).toBeTruthy();
    expect(existsSync(policyPath)).toBe(false);

    // Seed corrupted JSON
    await writeFile(
      vigilProjectPolicyPath(repoDir, { homeDir: home }),
      '{not-json',
      'utf8',
    ).catch(async () => {
      // Ensure parent dir exists first
      const { mkdir } = await import('node:fs/promises');
      await mkdir(path.dirname(policyPath), { recursive: true });
      await writeFile(policyPath, '{not-json', 'utf8');
    });

    const corruptUpsertRes = upsertProjectDeliveryContractSync({
      projectCwd: repoDir,
      contract: {
        id: 'good-contract',
        whenModified: ['src/**'],
        requireVerify: ['npm\\s+test'],
        label: 'Good contract',
        verifyHint: 'npm test',
      },
      homeDir: home,
    });
    expect(corruptUpsertRes.ok).toBe(false);
    expect(await readFile(policyPath, 'utf8')).toBe('{not-json');
  });

  it('cleanupLegacySkillGateDeliveryContractsSync removes only smartflow skill-gate:* contracts, preserves manual & other rules, skips corrupt JSON, and is idempotent', async () => {
    const home = await makeTempDir('vigil-cleanup-home-');

    // 1. Missing ~/.vigil/projects -> safe zero result
    expect(cleanupLegacySkillGateDeliveryContractsSync({ homeDir: home })).toEqual({
      scannedFiles: 0,
      cleanedFiles: 0,
      removedContracts: 0,
    });

    const repoA = await makeTempDir('vigil-cleanup-a-');
    const repoB = await makeTempDir('vigil-cleanup-b-');

    // Repo A: legacy smartflow skill-gate + manual delivery contract + manual skill-gate + non-skill-gate smartflow contract + commandGuard
    persistDenyCommandRuleSync({
      cwd: repoA,
      pattern: 'git\\s+push\\s+--force',
      reason: '禁止强推',
      homeDir: home,
    });
    upsertProjectDeliveryContractSync({
      projectCwd: repoA,
      contract: {
        id: 'skill-gate:cross-stack-verify',
        whenModified: ['macos/**'],
        requireVerify: ['npm\\s+run\\s+check:purity'],
        label: '旧版托管脚本门禁',
        verifyHint: 'run.sh',
        source: 'smartflow',
      },
      homeDir: home,
    });
    upsertProjectDeliveryContractSync({
      projectCwd: repoA,
      contract: {
        id: 'skill-gate:user-manual-gate',
        whenModified: ['src/**'],
        requireVerify: ['npm\\s+test'],
        label: '用户手写同名门禁',
        verifyHint: 'npm test',
        source: 'manual',
      },
      homeDir: home,
    });
    upsertProjectDeliveryContractSync({
      projectCwd: repoA,
      contract: {
        id: 'manual-ts-check',
        whenModified: ['src/**'],
        requireVerify: ['npm\\s+run\\s+typecheck'],
        label: '手写类型检查',
        verifyHint: 'npm run typecheck',
        source: 'manual',
      },
      homeDir: home,
    });
    upsertProjectDeliveryContractSync({
      projectCwd: repoA,
      contract: {
        id: 'distilled-pure-cmd',
        whenModified: ['src/**'],
        requireVerify: ['npm\\s+run\\s+build'],
        label: '纯命令交付契约',
        verifyHint: 'npm run build',
        source: 'smartflow',
      },
      homeDir: home,
    });

    // Repo B: corrupted rules.json (must be skipped safely without throwing or overwriting)
    const corruptPath = vigilProjectPolicyPath(repoB, { homeDir: home });
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.dirname(corruptPath), { recursive: true });
    await writeFile(corruptPath, '{broken-json', 'utf8');

    const firstPass = cleanupLegacySkillGateDeliveryContractsSync({ homeDir: home });
    expect(firstPass).toEqual({
      scannedFiles: 1,
      cleanedFiles: 1,
      removedContracts: 1,
    });

    const mergedA = loadMergedPolicySync(repoA, undefined, { homeDir: home });
    expect(mergedA.commandGuards).toHaveLength(1);
    expect(mergedA.deliveryContracts.map((c) => c.id)).toEqual([
      'skill-gate:user-manual-gate',
      'manual-ts-check',
      'distilled-pure-cmd',
    ]);

    // Second pass is strictly idempotent (zero writes)
    const secondPass = cleanupLegacySkillGateDeliveryContractsSync({ homeDir: home });
    expect(secondPass).toEqual({
      scannedFiles: 1,
      cleanedFiles: 0,
      removedContracts: 0,
    });
  });
});
