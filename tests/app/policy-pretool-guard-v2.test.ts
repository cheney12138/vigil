import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';
import {
  computeAddedLineNumbers,
  evaluateFileMutationPreToolGuard,
} from '../../src/app/policy-pretool-guard.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-pretool-v2-'): Promise<string> {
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

const V2_POLICY: AgentPulsePolicy = {
  version: 1,
  commandGuards: [],
  deliveryContracts: [],
  codeRules: [
    {
      id: 'domain-boundary',
      files: ['src/domain/**'],
      forbidImportsFrom: ['src/adapters/**', 'node:fs'],
      severity: 'red',
      reason: '领域层严禁依赖适配层或 node:fs',
    },
    {
      id: 'structured-comments',
      files: ['src/**'],
      commentPolicy: {
        mode: 'structured_only',
        allowUrls: true,
        allowIssueRefs: true,
        allowLanguageDocLinks: true,
        allowDocstrings: true,
        scope: 'added_lines_only',
      },
      severity: 'amber',
      reason: '新增注释须包含结构化引用',
    },
  ],
};

describe('computeAddedLineNumbers', () => {
  it('精确区分新增行与未改动上下文行', () => {
    const oldText = ['// legacy', 'const a = 1;', 'const b = 2;'].join('\n');
    const newText = ['// legacy', 'const a = 1;', '// newly added', 'const b = 2;'].join('\n');
    expect([...computeAddedLineNumbers(oldText, newText)]).toEqual([3]);
  });

  it('空旧文本时全部新行为新增', () => {
    expect([...computeAddedLineNumbers('', 'a\nb\nc')]).toEqual([1, 2, 3]);
  });
});

describe('policy-pretool-guard v2 — 写前拦截架构边界与增量注释规范', () => {
  it('PreToolUse 写盘前拦截 forbidImportsFrom（相对路径归一化）', () => {
    const result = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'edit_file',
      toolInput: {
        Path: 'src/domain/order.ts',
        Target: 'export const x = 1;',
        Replacement: "import { db } from '../adapters/db.js';\nexport const x = db;",
      },
      policy: V2_POLICY,
    });

    expect(result.decision).toBe('deny');
    expect(result.violations[0]?.ruleId).toBe('domain-boundary');
    expect(result.reason).toContain('src/adapters/**');
  });

  it('编辑旧文件时未改动的老注释绝不触发 commentPolicy', () => {
    const result = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'edit',
      toolInput: {
        file_path: 'src/app/service.ts',
        old_string: '// old legacy comment\nexport const a = 1;\n',
        new_string: '// old legacy comment\nexport const a = 2;\n',
      },
      policy: V2_POLICY,
    });

    expect(result.decision).toBe('allow');
    expect(result.violations).toEqual([]);
  });

  it('编辑旧文件时新增无引用普通注释触发 amber warn', () => {
    const result = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'edit',
      toolInput: {
        file_path: 'src/app/service.ts',
        old_string: '// old legacy comment\nexport const a = 1;\n',
        new_string: '// old legacy comment\n// added useless note\nexport const a = 2;\n',
      },
      policy: V2_POLICY,
    });

    expect(result.decision).toBe('warn');
    expect(result.violations[0]?.ruleId).toBe('structured-comments');
    expect(result.violations[0]?.line).toBe(2);
  });

  it('新建文件时全文件作为新增行检查 commentPolicy，含 URL / 工单号放行', () => {
    const bad = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'write_file',
      toolInput: {
        Path: 'src/app/brand-new.ts',
        Content: '// just explaining code\nexport const ok = true;\n',
      },
      policy: V2_POLICY,
    });
    expect(bad.decision).toBe('warn');

    const good = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'write_file',
      toolInput: {
        Path: 'src/app/brand-new.ts',
        Content: '// PROJ-101 workaround: https://example.com/issue/101\nexport const ok = true;\n',
      },
      policy: V2_POLICY,
    });
    expect(good.decision).toBe('allow');
  });

  it('write_file 覆盖已有磁盘文件时，自动与磁盘旧内容 diff，不误杀存量注释', async () => {
    const repoDir = await makeTempDir();
    const targetDir = path.join(repoDir, 'src', 'app');
    await mkdir(targetDir, { recursive: true });
    await writeFile(
      path.join(targetDir, 'existing.ts'),
      '// old legacy note\nexport const v = 1;\n',
      'utf8',
    );

    const allowRes = evaluateFileMutationPreToolGuard({
      cwd: repoDir,
      toolName: 'write_file',
      toolInput: {
        Path: 'src/app/existing.ts',
        Content: '// old legacy note\nexport const v = 2;\n',
      },
      policy: V2_POLICY,
    });
    expect(allowRes.decision).toBe('allow');

    const warnRes = evaluateFileMutationPreToolGuard({
      cwd: repoDir,
      toolName: 'write_file',
      toolInput: {
        Path: 'src/app/existing.ts',
        Content: '// old legacy note\n// brand new comment\nexport const v = 2;\n',
      },
      policy: V2_POLICY,
    });
    expect(warnRes.decision).toBe('warn');
    expect(warnRes.violations[0]?.line).toBe(2);
  });
});
