import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import {
  sanitizePipefailGrepInCommand,
  sanitizePipefailGrepInScript,
  verifyRetrospectiveOutput,
  type ProjectCausalDossier,
} from '../../src/domain/distillation/index.js';

function createBaseDossier(): ProjectCausalDossier {
  return {
    projectKey: 'proj-vigil',
    projectName: 'Vigil',
    projectCwd: '/Users/alice/work/agentBuild',
    generatedAt: 1_760_000_000_000,
    stats: {
      sessionCount: 6,
      turnCount: 80,
      totalExecErrors: 5,
      totalCorrections: 3,
      agentsBreakdown: { pi: 4, 'claude-code': 2 },
    },
    debugEpisodes: [
      {
        episodeId: 'DBG-01',
        kind: 'exec_workaround',
        sessionId: 'sess-1',
        agent: 'pi',
        date: '2026-12-10',
        recurrenceSessions: 3,
        failureCount: 4,
        symptom: 'xcodebuild 输出太长，用 grep 过滤 error/warning 时 0 匹配返回 1',
        failingCommand: 'xcodebuild test -scheme Vigil',
        errorSignature: 'exit code 1',
        workaroundOrVerifyCommand:
          'xcodebuild test -scheme Vigil | grep -E "error:|warning:"',
        touchedFiles: ['macos/Vigil.xcodeproj/project.pbxproj'],
        resolutionSummary: '需处理 grep 零匹配退出码避免 set -euo pipefail 中断',
      },
      {
        episodeId: 'DBG-02',
        kind: 'exec_code_fix',
        sessionId: 'sess-2',
        agent: 'claude-code',
        date: '2026-12-11',
        recurrenceSessions: 2,
        failureCount: 2,
        symptom: 'domain 层误引入 node:crypto 导致纯度校验失败',
        failingCommand: 'npm run check:purity',
        errorSignature: "from 'node:crypto'",
        workaroundOrVerifyCommand: 'npm run check:purity',
        touchedFiles: ['src/domain/distillation/retrospective-verifier.ts'],
        resolutionSummary: '使用纯 JS 确定性哈希替代 node:crypto',
      },
    ],
    correctionEpisodes: [
      {
        episodeId: 'COR-01',
        sessionId: 'sess-3',
        agent: 'pi',
        date: '2026-12-09',
        recurrenceSessions: 2,
        prevAssistantSummary: '执行了 pkill -9 Vigil',
        userCorrection: '严禁使用 kill -9 强杀 Vigil，请使用 SIGTERM',
        touchedFiles: ['macos/scripts/dev.sh'],
        followupActionSummary: '改用 mcak dev 优雅重启',
      },
    ],
    hotspotFiles: [
      {
        relativePath: 'src/domain/distillation/retrospective-verifier.ts',
        editSessions: 4,
        editCount: 9,
        errorAssociatedSessions: 1,
      },
    ],
    commandRecipes: [
      {
        recipeId: 'CMD-01',
        command: 'xcodebuild test -scheme Vigil | grep -E "error:|warning:"',
        sessionCount: 3,
        runCount: 6,
        failedCount: 2,
        isVerification: true,
        hasNonTrivialFlagsOrEnv: true,
      },
      {
        recipeId: 'CMD-02',
        command: 'npm run check:purity',
        sessionCount: 4,
        runCount: 8,
        failedCount: 1,
        isVerification: true,
        hasNonTrivialFlagsOrEnv: false,
      },
      {
        recipeId: 'CMD-03',
        command: 'npm run typecheck',
        sessionCount: 4,
        runCount: 8,
        failedCount: 0,
        isVerification: true,
        hasNonTrivialFlagsOrEnv: false,
      },
    ],
    existingRuleDocs: [],
    observedCommandCorpus: [
      'xcodebuild test -scheme Vigil | grep -E "error:|warning:"',
      'npm run check:purity',
      'npm run typecheck',
    ],
  };
}

const DEFAULT_META = {
  reportId: 'rep-p0-1',
  modelId: 'deepseek-chat',
  generatedAt: 1_760_000_100_000,
} as const;

describe('retrospective-verifier P0 fixes', () => {
  it('generates stable content-fingerprint itemId independent of array order and DBG-XX / COR-XX numbering', () => {
    const baseDossier = createBaseDossier();
    const itemA = {
      category: 'engineering_redline',
      title: 'DBG-02 domain 层严禁引入 node:crypto',
      problemStatement: 'domain 层误引入 node:crypto 导致 check:purity 报错',
      rootCause: '未遵守六边形架构纯度边界',
      solutionBody: '在 src/domain/distillation/retrospective-verifier.ts 中仅使用纯 JS FNV-1a 哈希。',
      affectedFiles: ['src/domain/distillation/retrospective-verifier.ts', 'src/domain/types.ts'],
      confidence: 0.9,
      evidenceRefs: [{ episodeId: 'DBG-02', summary: 'purity 校验失败' }],
    };
    const itemB = {
      category: 'hard_guard',
      title: '拦截 pkill -9 Vigil 强杀进程',
      problemStatement: '强杀进程导致数据库损坏',
      rootCause: '误用 -9 信号',
      solutionBody: '改用 SIGTERM 或 mcak dev 优雅重启。',
      affectedFiles: ['macos/scripts/dev.sh'],
      confidence: 0.85,
      guardKind: 'commandGuard',
      guardAction: 'deny',
      guardPattern: '\\bp?kill\\s+-9\\s+.*Vigil',
      blockedExample: 'pkill -9 Vigil',
      allowedExample: 'pkill -TERM Vigil',
      evidenceRefs: [{ episodeId: 'COR-01', summary: '禁止 kill -9' }],
    };
    const itemC = {
      category: 'executable_skill',
      title: 'Xcode 测试与双端纯度校验流',
      problemStatement: '构建日志冗长且易漏跑校验',
      rootCause: '缺乏固化多步脚本',
      solutionBody: '顺序执行 xcodebuild grep 过滤、check:purity 与 typecheck。',
      affectedFiles: ['macos/Vigil.xcodeproj/project.pbxproj'],
      confidence: 0.88,
      skillSteps: [
        'xcodebuild test -scheme Vigil | grep -E "error:|warning:"',
        'npm run check:purity',
        'npm run typecheck',
      ],
      evidenceRefs: [{ episodeId: 'DBG-01', summary: '过滤测试输出' }],
    };

    const report1 = verifyRetrospectiveOutput(
      { items: [itemA, itemB, itemC] },
      baseDossier,
      DEFAULT_META,
    );

    // 模拟重跑：数组顺序颠倒、置信度微调、DBG-02 -> DBG-12、COR-01 -> COR-99、标题标点与 affectedFiles 顺序微调
    const renumberedDossier: ProjectCausalDossier = {
      ...baseDossier,
      debugEpisodes: baseDossier.debugEpisodes.map((ep) =>
        ep.episodeId === 'DBG-02'
          ? { ...ep, episodeId: 'DBG-12' }
          : { ...ep, episodeId: 'DBG-88' },
      ),
      correctionEpisodes: baseDossier.correctionEpisodes.map((ep) => ({
        ...ep,
        episodeId: 'COR-99',
      })),
    };

    const report2 = verifyRetrospectiveOutput(
      {
        items: [
          {
            ...itemC,
            confidence: 0.96,
            evidenceRefs: [{ episodeId: 'DBG-88', summary: '重排后编号变更' }],
          },
          {
            ...itemB,
            confidence: 0.92,
            evidenceRefs: [{ episodeId: 'COR-99', summary: '重排后编号变更' }],
          },
          {
            ...itemA,
            title: 'DBG-12：domain 层严禁引入 node:crypto！',
            affectedFiles: ['src/domain/types.ts', 'src/domain/distillation/retrospective-verifier.ts'],
            confidence: 0.78,
            evidenceRefs: [{ episodeId: 'DBG-12', summary: '编号变为 DBG-12' }],
          },
        ],
      },
      renumberedDossier,
      DEFAULT_META,
    );

    expect(report1.items).toHaveLength(3);
    expect(report2.items).toHaveLength(3);

    const id1ByCat = new Map(report1.items.map((it) => [it.category, it.itemId]));
    const id2ByCat = new Map(report2.items.map((it) => [it.category, it.itemId]));

    expect(id1ByCat.get('engineering_redline')).toMatch(/^retro_engineering_redline_[0-9a-f]{10}$/);
    expect(id1ByCat.get('hard_guard')).toMatch(/^retro_hard_guard_[0-9a-f]{10}$/);
    expect(id1ByCat.get('executable_skill')).toMatch(/^retro_executable_skill_[0-9a-f]{10}$/);

    // 重排与 DBG-XX/COR-XX 漂移后 itemId 完全一致
    expect(id2ByCat.get('engineering_redline')).toBe(id1ByCat.get('engineering_redline'));
    expect(id2ByCat.get('hard_guard')).toBe(id1ByCat.get('hard_guard'));
    expect(id2ByCat.get('executable_skill')).toBe(id1ByCat.get('executable_skill'));
  });

  it('guards bare | grep / | egrep / | rg pipelines in L2_SKILL steps and set -euo pipefail scripts without breaking valid bash', () => {
    const dossier = createBaseDossier();
    const report = verifyRetrospectiveOutput(
      {
        items: [
          {
            category: 'executable_skill',
            title: 'Xcodebuild 过滤校验工作流',
            problemStatement: '直接管道 grep 在 0 匹配时触发 pipefail 退出 1',
            rootCause: 'set -euo pipefail 遇 grep exit 1 中止',
            solutionBody: '自动补齐 || true 防止构建成功却误判失败。',
            affectedFiles: ['macos/Vigil.xcodeproj/project.pbxproj'],
            confidence: 0.91,
            skillSteps: [
              'xcodebuild test -scheme Vigil | grep -E "error:|warning:"',
              'npm run check:purity',
              'npm run typecheck',
            ],
            evidenceRefs: [{ episodeId: 'DBG-01', summary: 'xcodebuild 过滤输出' }],
          },
        ],
      },
      dossier,
      DEFAULT_META,
    );

    expect(report.items).toHaveLength(1);
    const skillSteps = report.items[0]?.skillSteps ?? [];
    expect(skillSteps[0]).toBe('xcodebuild test -scheme Vigil | grep -E "error:|warning:" || true');
    expect(skillSteps[1]).toBe('npm run check:purity');

    // 验证已有 || true / || : 不重复拼接
    expect(sanitizePipefailGrepInCommand('xcodebuild build | grep error || true')).toBe(
      'xcodebuild build | grep error || true',
    );
    expect(sanitizePipefailGrepInCommand('xcodebuild build | rg warn || :')).toBe(
      'xcodebuild build | rg warn || :',
    );

    // 验证完整 set -euo pipefail 脚本改写与真实 bash 执行不会因 grep 0 匹配退出 1
    const rawScript = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'echo "BUILD SUCCEEDED" | grep -E "error:|warning:"',
      'echo "ALL TESTS PASSED" | rg "FAIL"',
      'MATCHED=$(echo "CLEAN" | egrep "ERROR")',
      'if echo "ok" | grep -q "missing"; then',
      '  echo "should not print"',
      'fi',
      'echo "echo | grep should stay quoted"',
      '# comment | grep ignored',
      'cat <<\'EOF\'',
      'heredoc | grep untouched',
      'EOF',
      'echo "DONE:$MATCHED"',
    ].join('\n');

    const guardedScript = sanitizePipefailGrepInScript(rawScript);
    expect(guardedScript).toContain('echo "BUILD SUCCEEDED" | grep -E "error:|warning:" || true');
    expect(guardedScript).toContain('echo "ALL TESTS PASSED" | rg "FAIL" || true');
    expect(guardedScript).toContain('MATCHED=$(echo "CLEAN" | egrep "ERROR" || true)');
    // 条件语句、引号、注释、heredoc 不被破坏
    expect(guardedScript).toContain('if echo "ok" | grep -q "missing"; then');
    expect(guardedScript).toContain('echo "echo | grep should stay quoted"');
    expect(guardedScript).toContain('# comment | grep ignored');
    expect(guardedScript).toContain('heredoc | grep untouched');

    // 把 rg 替换为 grep 实跑 bash 验证 exit code 0
    const runnableScript = guardedScript.replace('| rg "FAIL"', '| grep "FAIL"');
    const stdout = execFileSync('bash', ['-c', runnableScript], { encoding: 'utf8' });
    expect(stdout).toContain('DONE:');
  });
});
