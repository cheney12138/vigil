import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  evaluateCodeRules,
  evaluateCommandGuards,
  evaluateDeliveryContractExemptions,
  evaluateDeliveryContracts,
  mergePolicies,
  parsePolicyJson,
  type AgentPulsePolicy,
} from '@agentpulse/policy';
import { FsPolicyEvaluator } from '../src/adapters/policy/fs-policy-loader.js';
import { handleAgyPreToolUse } from '../src/app/agy-hook.js';
import {
  evaluateDeliveryReceipt,
  reconcileWaveWithPolicy,
  type FactEvent,
  type WorkWave,
  type WorkspacePolicyEvaluation,
} from '../src/domain/index.js';
import type { InteractionRequest, InteractionResponse } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-policy-'));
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

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-1',
    mode: 'single_turn',
    title: '实现策略检查',
    summary: '改动 1 个文件',
    userPrompt: '修改 src/domain/foo.ts',
    agentTypes: ['pi'],
    startedAt: 1000,
    isRunning: false,
    endedAt: 2000,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/domain/foo.ts'],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'verifying',
    microSteps: [],
    workers: [],
    codeChanges: [
      {
        path: 'src/domain/foo.ts',
        addedLines: 4,
        removedLines: 1,
        symbols: ['run'],
        editCount: 1,
      },
    ],
    deliveryReceipt: {
      verdict: 'verified_pass',
      summary: '改 1 文件 · vitest 通过',
      mutatedSourceFiles: 1,
      passedVerifyCommands: ['npx vitest run'],
    },
    ...overrides,
  };
}

describe('declarative policy enforcement', () => {
  it('parsePolicyJson + mergePolicies 支持仓库覆写、enabled: false 禁用与非法正则跳过', () => {
    const globalPolicy = parsePolicyJson(
      JSON.stringify({
        commandGuards: [
          { id: 'deny-rm', pattern: '\\brm\\s+-rf\\b', action: 'deny', reason: '禁止强制删除' },
          { id: 'bad-regex', pattern: '[unclosed', action: 'deny', reason: '非法正则' },
          { id: 'confirm-deploy', pattern: '\\bdeploy\\b', action: 'confirm', reason: '上线确认' },
        ],
        codeRules: [
          {
            id: 'no-fs-in-domain',
            files: ['src/domain/**'],
            forbidPattern: 'node:fs',
            severity: 'red',
            reason: '领域层禁止依赖 node:fs',
          },
        ],
      }),
    );
    const repoPolicy = parsePolicyJson(
      JSON.stringify({
        commandGuards: [
          { id: 'deny-rm', pattern: '\\brm\\b', action: 'confirm', reason: '仓库降级为确认' },
          { id: 'confirm-deploy', pattern: '\\bdeploy\\b', action: 'confirm', reason: '禁用', enabled: false },
        ],
      }),
    );

    expect(globalPolicy.commandGuards.map((r) => r.id)).toEqual(['deny-rm', 'confirm-deploy']);
    // 默认（allowDowngrade: false）阻止仓库覆写降级或禁用全局 deny 规则，但允许禁用 confirm 规则
    const merged = mergePolicies(globalPolicy, repoPolicy);
    expect(merged.commandGuards).toHaveLength(1);
    expect(merged.commandGuards[0]?.action).toBe('deny');
    expect(merged.commandGuards[0]?.reason).toBe('禁止强制删除');
    expect(merged.codeRules).toHaveLength(1);

    // 显式 allowDowngrade: true（如本机私密项目覆写）允许降级/禁用
    const trustedMerged = mergePolicies(globalPolicy, repoPolicy, { allowDowngrade: true });
    expect(trustedMerged.commandGuards).toHaveLength(1);
    expect(trustedMerged.commandGuards[0]?.action).toBe('confirm');
    expect(trustedMerged.commandGuards[0]?.reason).toBe('仓库降级为确认');
  });

  it('evaluateCodeRules 精确命中 file:line 并跳过注释行', () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'no-node-fs',
          files: ['src/domain/**'],
          forbidPattern: "from ['\"]node:fs['\"]",
          ignoreCommentLines: true,
          severity: 'red',
          reason: '领域内核严禁引入 node:fs',
        },
      ],
    };

    const hits = evaluateCodeRules(
      [
        {
          path: 'src/domain/pure.ts',
          content: [
            "// import { readFileSync } from 'node:fs';",
            'export const ok = 1;',
            "import { statSync } from 'node:fs';",
          ].join('\n'),
        },
      ],
      policy,
    );

    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      ruleId: 'no-node-fs',
      kind: 'code',
      severity: 'red',
      filePath: 'src/domain/pure.ts',
      line: 3,
    });
    expect(hits[0]?.reason).toContain('pure.ts:3');
    expect(hits[0]?.fixPrompt).toContain('触发仓库安全规则');
    expect(hits[0]?.fixPrompt).toContain('领域内核严禁引入 node:fs');
    expect(hits[0]?.fixPrompt).not.toContain('no-node-fs');

    const protectHits = evaluateCodeRules(
      [{ path: '.env.production', content: 'SECRET=1' }],
      {
        version: 1,
        commandGuards: [],
        deliveryContracts: [],
        codeRules: [
          {
            id: 'vigil-preset-protect-env',
            files: ['.env.*'],
            protectPath: true,
            severity: 'red',
            reason: '禁止修改生产环境配置',
          },
        ],
      },
    );
    expect(protectHits).toHaveLength(1);
    expect(protectHits[0]?.ruleId).toBe('vigil-preset-protect-env');
    expect(protectHits[0]?.fixPrompt).toContain('命中受保护路径规则');
    expect(protectHits[0]?.fixPrompt).toContain('禁止修改生产环境配置');
    expect(protectHits[0]?.fixPrompt).not.toContain('vigil-preset-');
  });

  it('handleAgyPreToolUse 对 commandGuards 执行 0ms deny 与 confirm 交互卡片路由', async () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      codeRules: [],
      deliveryContracts: [],
      commandGuards: [
        { id: 'block-push', pattern: '\\bgit\\s+push\\b', action: 'deny', reason: '禁止自动 push' },
        { id: 'ask-release', pattern: '\\bmcak\\s+release\\b', action: 'confirm', reason: '发版需确认' },
      ],
    };
    const requestInteraction = vi.fn<
      (req: InteractionRequest, timeoutMs: number) => Promise<InteractionResponse>
    >(async (req) => ({ requestId: req.requestId, action: 'allow' }));

    const denied = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { command: 'git push origin main' } } },
      { policy, requestInteraction },
    );
    expect(denied.decision).toBe('deny');
    if (denied.decision === 'deny') {
      expect(denied.reason).toBe('【仓库安全拦截】禁止自动 push');
      expect(denied.reason).not.toContain('block-push');
      expect(denied.reason).toContain('禁止自动 push');
    }
    expect(requestInteraction).not.toHaveBeenCalled();

    const confirmed = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { command: 'mcak release 1.4.0' } } },
      { policy, requestInteraction },
    );
    expect(confirmed.decision).toBe('allow');
    expect(requestInteraction).toHaveBeenCalledTimes(1);
    expect(requestInteraction.mock.calls[0]?.[0].reason).toContain('发版需确认');
  });

  it('reconcileWaveWithPolicy 拦截运行中红线、已结束红线及缺失交付契约', () => {
    const redEval: WorkspacePolicyEvaluation = {
      waveId: 'wave-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [
        {
          ruleId: 'no-node-fs',
          kind: 'code',
          severity: 'red',
          filePath: 'src/domain/foo.ts',
          line: 2,
          reason: '领域层禁止 node:fs（foo.ts:2）',
          fixPrompt: '移除 src/domain/foo.ts:2 的 node:fs 导入。',
        },
      ],
    };

    const runningReconciled = reconcileWaveWithPolicy(
      makeWave({ isRunning: true, endedAt: undefined }),
      redEval,
    );
    expect(runningReconciled.health).toBe('alert');
    expect(runningReconciled.activeGuardrail).toMatchObject({
      code: 'policy_violation',
      severity: 'red',
      proactiveBanner: true,
    });
    expect(runningReconciled.activeAlertBanner).toBe('领域层禁止 node:fs（foo.ts:2）');

    const finishedRed = reconcileWaveWithPolicy(makeWave(), redEval);
    expect(finishedRed.health).toBe('alert');
    expect(finishedRed.evidenceLevel).toBe('failing_loop');
    expect(finishedRed.deliveryReceipt?.verdict).toBe('failing_exit');
    expect(finishedRed.deliveryReceipt?.policyViolationCount).toBe(1);
    expect(finishedRed.handoffSummary).toContain('结束（测试未通过）');
    expect(finishedRed.deliveryReceipt?.summary).toContain('违反项目规则：');

    const contractGapWave = reconcileWaveWithPolicy(makeWave(), {
      waveId: 'wave-1',
      ruleCount: 1,
      codeViolations: [],
      contractGaps: [
        {
          contractId: 'ts-typecheck',
          label: 'TypeScript 类型检查',
          missingPatterns: ['typecheck'],
          matchedFiles: ['src/domain/foo.ts'],
          verifyHint: 'npm run typecheck',
        },
      ],
    });
    expect(contractGapWave.health).toBe('watch');
    expect(contractGapWave.deliveryReceipt?.verdict).toBe('unverified_mutation');
    expect(contractGapWave.deliveryReceipt?.summary).toContain('缺少项目验收：TypeScript 类型检查');
    expect(contractGapWave.deliveryReceipt?.followUpPrompt).toContain('npm run typecheck');
  });

  it('FsPolicyEvaluator + evaluateDeliveryReceipt 端到端检出真实临时仓库中的代码红线与契约缺口', async () => {
    const repoDir = await makeTempDir();
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, 'src', 'domain'), { recursive: true });
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        codeRules: [
          {
            id: 'domain-pure',
            files: ['src/domain/**'],
            forbidPattern: 'node:child_process',
            severity: 'red',
            reason: 'domain 严禁 child_process',
          },
        ],
        deliveryContracts: [
          {
            id: 'require-purity',
            whenModified: ['src/domain/**'],
            requireVerify: ['check:purity'],
            label: '纯度检查',
            verifyHint: 'npm run check:purity',
          },
        ],
      }),
      'utf8',
    );
    await writeFile(
      path.join(repoDir, 'src', 'domain', 'bad.ts'),
      "import { execSync } from 'node:child_process';\nexport const x = execSync;\n",
      'utf8',
    );

    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: 1000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'write_file',
        category: 'mutate',
        targetPath: 'src/domain/bad.ts',
      },
      { id: 'f2', parentId: 'f1', ts: 1100, kind: 'action_finished', callId: 'c1', tool: 'write_file', isError: false },
      {
        id: 'f3',
        parentId: 'f2',
        ts: 1200,
        kind: 'action_started',
        callId: 'c2',
        tool: 'run_command',
        category: 'verify',
        command: 'npm run typecheck',
      },
      { id: 'f4', parentId: 'f3', ts: 1300, kind: 'action_finished', callId: 'c2', tool: 'run_command', isError: false },
    ];
    const receipt = evaluateDeliveryReceipt({ facts, cwd: repoDir });
    expect(receipt.verdict).toBe('verified_pass');
    expect(receipt.passedVerifyCommands).toEqual(['npm run typecheck']);

    const evaluator = new FsPolicyEvaluator({
      globalPolicyPath: path.join(repoDir, 'nonexistent-global.json'),
    });
    const wave = makeWave({
      touchedFiles: ['src/domain/bad.ts'],
      codeChanges: [{ path: 'src/domain/bad.ts', addedLines: 2, removedLines: 0, symbols: [], editCount: 1 }],
      deliveryReceipt: receipt,
    });
    const evaluation = await evaluator.evaluateWave(repoDir, wave);
    expect(evaluation).toBeDefined();
    expect(evaluation?.codeViolations).toHaveLength(1);
    expect(evaluation?.codeViolations[0]?.ruleId).toBe('domain-pure');
    expect(evaluation?.contractGaps).toHaveLength(1);
    expect(evaluation?.contractGaps[0]?.contractId).toBe('require-purity');

    const reconciled = reconcileWaveWithPolicy(wave, evaluation!);
    expect(reconciled.deliveryReceipt?.verdict).toBe('failing_exit');
    expect(reconciled.deliveryReceipt?.policyViolationCount).toBe(2);
  });
});

describe('evaluateCommandGuards 引号数据脱敏与防绕过', () => {
  const guardPolicy = {
    version: 1 as const,
    commandGuards: [
      {
        id: 'deny-force-push',
        pattern: '\\bgit\\s+push\\b[^\\n]*(?:--force\\b|--force-with-lease\\b|-f\\b)',
        action: 'deny' as const,
        reason: '禁止强推',
      },
      {
        id: 'no-git-commit-push',
        pattern: '\\bgit\\s+(?:commit|push)\\b',
        action: 'confirm' as const,
        reason: '严禁擅自 git commit / push',
      },
      {
        id: 'block-pkill-9',
        pattern: '\\bpkill\\s+-9\\b',
        action: 'deny' as const,
        reason: '禁止 pkill -9',
      },
    ],
    codeRules: [],
    deliveryContracts: [],
  };

  it('不误伤 tail | grep / rg / echo 引号里的检索词', () => {
    expect(
      evaluateCommandGuards(
        'tail -n 30 ~/Library/Logs/AgentPulse/daemon-trace.jsonl 2>/dev/null | grep -E "git push|interaction|hook_decision" | tail -n 10',
        guardPolicy,
      ),
    ).toBeUndefined();
    expect(evaluateCommandGuards('rg "pkill -9" src/', guardPolicy)).toBeUndefined();
    expect(evaluateCommandGuards('echo "git push --force origin main"', guardPolicy)).toBeUndefined();
  });

  it('不把 commit message / --notes / 后续命令 -f 误判为强推', () => {
    const commitHit = evaluateCommandGuards(
      'git commit -m "fix: block git push --force in policy"',
      guardPolicy,
    );
    expect(commitHit?.rule.id).toBe('no-git-commit-push');

    const chainHit = evaluateCommandGuards(
      'git push origin feature/demo && rm -f /tmp/demo.txt',
      guardPolicy,
    );
    expect(chainHit?.rule.id).toBe('no-git-commit-push');
  });

  it('严防通过命令替换或 shell 包装器绕过红线', () => {
    expect(
      evaluateCommandGuards('echo "$(git push --force origin main)"', guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards('echo `pkill -9 Vigil`', guardPolicy)?.rule.id,
    ).toBe('block-pkill-9');
    expect(
      evaluateCommandGuards('bash -c "git push --force origin main"', guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards('grep -E "git push" a.log && git push origin main', guardPolicy)?.rule.id,
    ).toBe('no-git-commit-push');
  });

  it('不误伤纯文本提示词变量赋值与非解释器 heredoc（如 nocode send "$MSG"）', () => {
    const promptCmd =
      "MSG='请检查提交内容。不要执行 git reset、git clean、git push，不要修改任何业务代码。'; printf '%s' \"$MSG\" | wc -c | xargs printf \"字节数=%s\\n\"; nocode send cli-2ad1rc4zu9dagz18 \"$MSG\" 2>&1 | tail -6";
    expect(evaluateCommandGuards(promptCmd, guardPolicy)).toBeUndefined();

    const heredocPromptCmd = [
      "cat <<'EOF' > /tmp/prompt.txt",
      '不要执行 git push --force origin main，也不要 pkill -9 Vigil。',
      'EOF',
    ].join('\n');
    expect(evaluateCommandGuards(heredocPromptCmd, guardPolicy)).toBeUndefined();

    expect(
      evaluateCommandGuards('gh pr create --title "禁止 git push -f" --body "不要执行 git push"', guardPolicy),
    ).toBeUndefined();
  });

  it('严防通过变量赋值 + eval/bash/段首执行或 heredoc 命令替换绕过红线', () => {
    expect(
      evaluateCommandGuards("MSG='git push --force origin main'; eval \"$MSG\"", guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards("CMD='git push --force origin main'; bash -c \"$CMD\"", guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards("CMD='git push origin main'; $CMD", guardPolicy)?.rule.id,
    ).toBe('no-git-commit-push');
    expect(
      evaluateCommandGuards('MSG="$(git push --force origin main)"; nocode send id "$MSG"', guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards("bash <<'EOF'\ngit push --force origin main\nEOF", guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards('cat <<EOF > /tmp/p.txt\n$(git push --force origin main)\nEOF', guardPolicy)?.rule.id,
    ).toBe('deny-force-push');
  });

  it('放行 sqlite3 安全 SQL 单引号字面量且严防 -init / .shell / load_extension / 命令替换绕过', () => {
    const sqlitePolicy = {
      ...guardPolicy,
      commandGuards: [
        ...guardPolicy.commandGuards,
        {
          id: 'deny-drop-table',
          pattern: '\\bDROP\\s+TABLE\\b',
          action: 'deny' as const,
          reason: '禁止删表',
        },
      ],
    };

    // 1. 现场误报回归：SQL 字符串里的 '*git push*' 与转义 '' 不误触发
    expect(
      evaluateCommandGuards(
        'sqlite3 ~/.agentpulse/policy.db "SELECT SUM(CASE WHEN raw_command GLOB \'*git push*\' THEN 1 ELSE 0 END) FROM policy_hits"',
        sqlitePolicy,
      ),
    ).toBeUndefined();
    expect(
      evaluateCommandGuards(
        'sqlite3 db "SELECT \'it\'\'s git push --force\' FROM policy_hits"',
        sqlitePolicy,
      ),
    ).toBeUndefined();

    // 2. 未加引号的 SQL 危险关键字（DROP TABLE / DELETE FROM）保持可见
    expect(
      evaluateCommandGuards(
        'sqlite3 db "DROP TABLE hits; SELECT \'*git push*\'"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-drop-table');

    // 3. 双引号内命令替换 $(...) / 反引号仍被提取扫描
    expect(
      evaluateCommandGuards(
        'sqlite3 db "SELECT \'$(git push --force origin main)\'"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards(
        'sqlite3 db "SELECT \'`git push --force origin main`\'"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');

    // 4. 严防 -init / --init / .shell / load_extension 绕过
    expect(
      evaluateCommandGuards(
        'sqlite3 -init /tmp/evil.sql db "SELECT \'git push --force\'"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards(
        'sqlite3 --init=/tmp/evil.sql db "SELECT \'git push --force\'"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards(
        'sqlite3 db "SELECT 1;\n.shell git push --force origin main"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards(
        'sqlite3 db ".shell \'git push --force origin main\'"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards(
        'sqlite3 db "SELECT load_extension(\'/tmp/evil.so\', \'git push --force\')"',
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');

    // 5. sqlite3 heredoc：安全 SQL 剥离，含点命令/load_extension 保留拦截
    expect(
      evaluateCommandGuards(
        "sqlite3 db << 'EOF'\nSELECT '*git push*';\nEOF",
        sqlitePolicy,
      ),
    ).toBeUndefined();
    expect(
      evaluateCommandGuards(
        "sqlite3 db << 'EOF'\n.shell git push --force origin main\nEOF",
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
    expect(
      evaluateCommandGuards(
        "sqlite3 db << 'EOF'\nSELECT load_extension('/tmp/x.so', 'git push --force');\nEOF",
        sqlitePolicy,
      )?.rule.id,
    ).toBe('deny-force-push');
  });
});

describe('deliveryContracts mode=exempt/syntax_only 与 policy-reconciler 计数/豁免对账', () => {
  it('parsePolicyJson + evaluateDeliveryContracts + evaluateDeliveryContractExemptions 支持 mode=exempt/syntax_only', () => {
    const policy = parsePolicyJson(
      JSON.stringify({
        deliveryContracts: [
          {
            id: 'exempt-custom-dsl',
            whenModified: ['scripts/*.dsl'],
            mode: 'exempt',
            requireVerify: [],
            verifyHint: '',
          },
          {
            id: 'syntax-only-flow-json',
            whenModified: ['flow_save_*.json'],
            mode: 'syntax_only',
            label: '仅做 JSON 语法检查',
            requireVerify: [],
            verifyHint: '',
          },
          {
            id: 'require-locale-check',
            whenModified: ['locales/*.json'],
            mode: 'require_verify',
            requireVerify: ['i18n:check'],
            label: 'i18n 文案校验',
            verifyHint: 'npm run i18n:check',
          },
        ],
      }),
    );

    expect(policy.deliveryContracts).toHaveLength(3);
    expect(policy.deliveryContracts[0]).toMatchObject({
      id: 'exempt-custom-dsl',
      mode: 'exempt',
      requireVerify: [],
      label: '项目契约豁免',
      verifyHint: '',
    });
    expect(policy.deliveryContracts[1]).toMatchObject({
      id: 'syntax-only-flow-json',
      mode: 'syntax_only',
      label: '仅做 JSON 语法检查',
    });

    // exempt/syntax_only 绝不产出 DeliveryContractGap；require_verify 正常产出 gap
    const gaps = evaluateDeliveryContracts(
      ['scripts/rule.dsl', 'flow_save_input.json', 'locales/zh.json'],
      [],
      policy,
    );
    expect(gaps.map((g) => g.contractId)).toEqual(['require-locale-check']);

    // evaluateDeliveryContractExemptions 返回去重规范化路径
    expect(
      evaluateDeliveryContractExemptions(
        ['./scripts/rule.dsl', 'scripts/rule.dsl', 'flow_save_input.json', 'locales/zh.json'],
        policy,
      ),
    ).toEqual(['scripts/rule.dsl', 'flow_save_input.json']);
  });

  it('reconcileWaveWithPolicy 修复 contractGaps 命中普通 JSON 时不再输出 改 0 文件', () => {
    const jsonOnlyWave = makeWave({
      touchedFiles: ['locales/zh.json'],
      codeChanges: [{ path: 'locales/zh.json', addedLines: 2, removedLines: 1, symbols: [], editCount: 1 }],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '改 1 非代码文件',
        mutatedSourceFiles: 0,
        mutatedNonCodeFiles: 1,
        verificationScope: 'none',
      },
    });

    const reconciled = reconcileWaveWithPolicy(jsonOnlyWave, {
      waveId: 'wave-1',
      ruleCount: 1,
      codeViolations: [],
      contractGaps: [
        {
          contractId: 'require-locale-check',
          label: 'i18n 文案校验',
          missingPatterns: ['i18n:check'],
          matchedFiles: ['locales/zh.json'],
          verifyHint: 'npm run i18n:check',
        },
      ],
    });

    expect(reconciled.deliveryReceipt?.verdict).toBe('unverified_mutation');
    expect(reconciled.deliveryReceipt?.mutatedSourceFiles).toBe(1);
    expect(reconciled.deliveryReceipt?.summary).toBe('改 1 文件 · 缺少项目验收：i18n 文案校验');
  });

  it('FsPolicyEvaluator + reconcileWaveWithPolicy 支持契约豁免双向降级（仅当所有默认门禁文件都被豁免时）', async () => {
    const repoDir = await makeTempDir();
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        deliveryContracts: [
          {
            id: 'exempt-dsl',
            whenModified: ['custom/**/*.dsl'],
            mode: 'exempt',
            requireVerify: [],
            label: '自定义 DSL 免编译',
            verifyHint: '',
          },
        ],
      }),
      'utf8',
    );

    const evaluator = new FsPolicyEvaluator({
      globalPolicyPath: path.join(repoDir, 'nonexistent-global.json'),
    });

    // 1. 仅改动被契约豁免的 custom/flow.dsl -> 降级为 read_only
    const exemptWave = makeWave({
      health: 'watch',
      evidenceLevel: 'unverified_mutation',
      touchedFiles: ['custom/flow.dsl'],
      codeChanges: [
        { path: 'custom/flow.dsl', addedLines: 3, removedLines: 0, symbols: [], editCount: 1 },
      ],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 1 文件 · 末次改动后未跑编译/测试',
        mutatedSourceFiles: 1,
        followUpPrompt: '请跑测试',
      },
    });
    const evalExempt = await evaluator.evaluateWave(repoDir, exemptWave);
    expect(evalExempt?.contractExemptFiles).toEqual(['custom/flow.dsl']);
    expect(evalExempt?.contractGaps).toEqual([]);

    const downgraded = reconcileWaveWithPolicy(exemptWave, evalExempt!, repoDir);
    expect(downgraded.health).toBe('healthy');
    expect(downgraded.evidenceLevel).toBe('static_only');
    expect(downgraded.deliveryReceipt).toMatchObject({
      verdict: 'read_only',
      mutatedSourceFiles: 0,
      mutatedNonCodeFiles: 1,
      verificationScope: 'none',
      summary: '改 1 文件 · 已由项目契约豁免编译验证',
    });
    expect(downgraded.deliveryReceipt?.followUpPrompt).toBeUndefined();

    // 2. 同时改动了未豁免源码 src/domain/foo.ts -> 不得降级
    const mixedWave = makeWave({
      health: 'watch',
      evidenceLevel: 'unverified_mutation',
      touchedFiles: ['custom/flow.dsl', 'src/domain/foo.ts'],
      codeChanges: [
        { path: 'custom/flow.dsl', addedLines: 3, removedLines: 0, symbols: [], editCount: 1 },
        { path: 'src/domain/foo.ts', addedLines: 2, removedLines: 0, symbols: [], editCount: 1 },
      ],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 2 文件 · 末次改动后未跑编译/测试',
        mutatedSourceFiles: 2,
      },
    });
    const evalMixed = await evaluator.evaluateWave(repoDir, mixedWave);
    expect(evalMixed?.contractExemptFiles).toEqual(['custom/flow.dsl']);
    const notDowngraded = reconcileWaveWithPolicy(mixedWave, evalMixed!, repoDir);
    expect(notDowngraded.deliveryReceipt?.verdict).toBe('unverified_mutation');
    expect(notDowngraded.deliveryReceipt?.mutatedSourceFiles).toBe(2);
  });
});
