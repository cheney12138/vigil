import { describe, expect, it } from 'vitest';

import {
  buildWorkspaceSummaries,
  isHighImpactConfigPath,
  isTestFilePath,
  parseUnifiedDiffChanges,
  reconcileWaveWithSilentRisk,
  scanWaveSilentRisks,
} from '../../src/domain/index.js';
import type { WorkWaveSessionInput } from '../../src/domain/work-wave.js';
import type {
  FileChangeSummary,
  SessionProjection,
  SessionSummary,
  TurnProjection,
  WorkWave,
  WorkspaceSilentRiskInput,
} from '../../src/domain/types.js';

/**
 * 纯领域单测：Silent Risk Radar（静默风险雷达）+ Option-A 交付回执对账。
 * 零 I/O、零 LLM、零时钟。
 */

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/agent-pulse';

const EMPTY_SUMMARY: SessionSummary = {
  totalTurns: 0,
  totalFacts: 0,
  totalActions: 0,
  totalMutations: 0,
  totalVerifies: 0,
  verifyPassCount: 0,
  verifyFailCount: 0,
  probeCount: 0,
  errorCount: 0,
  compactionCount: 0,
  uniqueTouchedFiles: [],
  durationMs: 0,
  unverifiedMutationsRemaining: 0,
};

function makeFileChange(path: string): FileChangeSummary {
  return {
    path,
    addedLines: 4,
    removedLines: 2,
    symbols: [],
    editCount: 1,
  };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-1',
    workspaceId: CWD,
    projectName: 'agent-pulse',
    mode: 'single_turn',
    title: '实现静默风险扫描',
    summary: '修改核心模块',
    startedAt: TS,
    endedAt: TS + 30_000,
    isRunning: false,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    primarySessionId: 'sess-1',
    agentTypes: ['pi'],
    totalWorkerCount: 1,
    runningWorkerCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    workers: [],
    deliveryReceipt: {
      verdict: 'verified_pass',
      summary: '改 1 文件 · vitest 全部通过',
      mutatedSourceFiles: 1,
    },
    ...overrides,
  };
}

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '修复并验证',
    startedAt: TS,
    endedAt: TS + 30_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 5,
    mutationCount: 2,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: ['src/api.ts'],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    lifecycleState: 'idle',
    health: 'healthy',
    currentTurnPrompt: '',
    episodes: [],
    turns: [],
    alerts: [],
    annotations: [],
    summary: EMPTY_SUMMARY,
    pendingL2Triggers: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<WorkWaveSessionInput> = {}): WorkWaveSessionInput {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    projectName: 'agent-pulse',
    liveState: 'idle',
    lastActivityAt: TS + 30_000,
    headline: '空闲 · 等待指令',
    projection: makeProjection(),
    ...overrides,
  };
}

// ============================================================================
// 1. Unified Diff Parser & Path Predicates
// ============================================================================

describe('parseUnifiedDiffChanges', () => {
  it('精确追踪多个 hunk 的 1-based 行号，并忽略 diff 元数据行与上下文行', () => {
    const diff = [
      'diff --git a/src/foo.ts b/src/foo.ts',
      'index 1111111..2222222 100644',
      '--- a/src/foo.ts',
      '+++ b/src/foo.ts',
      '@@ -10,4 +12,4 @@ export function demo() {',
      ' const keep = true;',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '+const extra = 3;',
      ' return newVal;',
      '@@ -30 +33,1 @@',
      '-oldTail();',
      '+newTail();',
      '\\ No newline at end of file',
    ].join('\n');

    expect(parseUnifiedDiffChanges(diff)).toEqual([
      { kind: 'removed', line: 13, text: 'const oldVal = 1;' },
      { kind: 'added', line: 13, text: 'const newVal = 2;' },
      { kind: 'added', line: 14, text: 'const extra = 3;' },
      { kind: 'removed', line: 33, text: 'oldTail();' },
      { kind: 'added', line: 33, text: 'newTail();' },
    ]);
  });

  it('全删文件 hunk (+0,0) 时行号钳位为 >= 1', () => {
    const diff = [
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export const GONE = 1;',
      '-export const GONE_TOO = 2;',
    ].join('\n');

    expect(parseUnifiedDiffChanges(diff)).toEqual([
      { kind: 'removed', line: 1, text: 'export const GONE = 1;' },
      { kind: 'removed', line: 1, text: 'export const GONE_TOO = 2;' },
    ]);
  });
});

describe('isTestFilePath & isHighImpactConfigPath', () => {
  it('准确识别各语言测试文件路径', () => {
    expect(isTestFilePath('tests/domain/silent-risk.test.ts')).toBe(true);
    expect(isTestFilePath('src/__tests__/foo.ts')).toBe(true);
    expect(isTestFilePath('src/foo.spec.tsx')).toBe(true);
    expect(isTestFilePath('macos/Tests/PulseStoreTests.swift')).toBe(true);
    expect(isTestFilePath('macos/FooTest.swift')).toBe(true);
    expect(isTestFilePath('src/domain/silent-risk-scanner.ts')).toBe(false);
  });

  it('准确识别高风险配置、构建、权限与门禁边界文件', () => {
    for (const p of [
      'package.json',
      'packages/policy/package.json',
      'macos/Package.swift',
      'Cargo.toml',
      'go.mod',
      'pyproject.toml',
      'Makefile',
      'macos/Resources/Info.plist',
      '.env',
      '.env.local',
      '.env.production',
      'tsconfig.json',
      'tsconfig.base.json',
      '.agentpulse/rules.json',
      '.github/workflows/ci.yml',
      'Dockerfile',
      'Dockerfile.prod',
      'docker-compose.prod.yaml',
      'macos/Resources/App.entitlements',
      'macos/scripts/build-app.sh',
      'vitest.config.ts',
      'vite.config.mts',
    ]) {
      expect(isHighImpactConfigPath(p), p).toBe(true);
    }

    expect(isHighImpactConfigPath('src/domain/types.ts')).toBe(false);
    expect(isHighImpactConfigPath('package-lock.json')).toBe(false);
    expect(isHighImpactConfigPath('README.md')).toBe(false);
  });
});

// ============================================================================
// 2. Wave-Scoping & 5 Deterministic Silent Risk Rules
// ============================================================================

describe('scanWaveSilentRisks · 波次隔离与 5 条静默风险规则', () => {
  it('严格按 wave.codeChanges 作用域隔离：忽略 wave 之外的脏工作区 diff，且支持路径归一化', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('./src/safe.ts'),
        makeFileChange('/tmp/scratch-debug.ts'),
      ],
    });
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src\\safe.ts',
          unifiedDiff: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n',
        },
        {
          filePath: 'src/unrelated-dirty.ts',
          unifiedDiff: [
            '@@ -10,2 +10,2 @@',
            '-export function criticalApi(id: string): void {',
            '+export function criticalApi(id: number): void {',
          ].join('\n'),
        },
      ],
    });

    expect(report).toBeUndefined();
  });

  it('Rule 1 (public_contract_change): 仅在修改/删除已有导出或公共签名时命中，纯新增 export 不误报', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('src/api.ts'),
        makeFileChange('src/additive.ts'),
        makeFileChange('macos/Sources/Service.swift'),
        makeFileChange('pkg/server.go'),
        makeFileChange('crates/lib.rs'),
        makeFileChange('py/handler.py'),
        makeFileChange('jvm/Client.java'),
        makeFileChange('src/comments-only.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/api.ts',
          unifiedDiff:
            '@@ -5,1 +5,1 @@\n-export async function fetchUser(id: string): Promise<void> {\n+export async function fetchUser(id: number): Promise<void> {\n',
        },
        {
          filePath: 'src/additive.ts',
          unifiedDiff:
            '@@ -20,0 +21,3 @@\n+export function brandNewHelper(): string {\n+  return "ok";\n+}\n',
        },
        {
          filePath: 'macos/Sources/Service.swift',
          unifiedDiff:
            '@@ -12,1 +12,1 @@\n-@MainActor public final class PulseStore {\n+@MainActor public final class PulseStore: ObservableObject {\n',
        },
        {
          filePath: 'pkg/server.go',
          unifiedDiff:
            '@@ -8,1 +8,1 @@\n-func (s *Server) Handle(ctx context.Context) error {\n+func (s *Server) Handle() error {\n',
        },
        {
          filePath: 'crates/lib.rs',
          unifiedDiff:
            '@@ -3,1 +3,1 @@\n-pub async fn run_job(id: u64) {\n+pub async fn run_job(id: &str) {\n',
        },
        {
          filePath: 'py/handler.py',
          unifiedDiff:
            '@@ -1,4 +1,4 @@\n-def handle_event(payload: dict):\n+def handle_event(payload: dict, strict: bool = True):\n     def _nested():\n         pass\n',
        },
        {
          filePath: 'jvm/Client.java',
          unifiedDiff:
            '@@ -4,1 +4,1 @@\n-public String getToken(String scope) {\n+public String getToken() {\n',
        },
        {
          filePath: 'src/comments-only.ts',
          unifiedDiff:
            '@@ -1,2 +1,1 @@\n-// export function commentedOut(): void {}\n const x = 1;\n',
        },
      ],
    });

    expect(report).toBeDefined();
    const contractFiles = report!.findings
      .filter((f) => f.code === 'public_contract_change')
      .map((f) => f.filePath);
    expect(contractFiles).toEqual([
      'src/api.ts',
      'pkg/server.go',
      'crates/lib.rs',
      'jvm/Client.java',
      'macos/Sources/Service.swift',
      'py/handler.py',
    ]);
    expect(contractFiles).not.toContain('src/additive.ts');
    expect(contractFiles).not.toContain('src/comments-only.ts');
    expect(
      report!.findings.find((f) => f.filePath === 'macos/Sources/Service.swift')?.severity,
    ).toBe('medium');
    expect(
      report!.findings.find((f) => f.filePath === 'py/handler.py')?.severity,
    ).toBe('medium');
    expect(report!.findings[0]).toMatchObject({
      code: 'public_contract_change',
      severity: 'high',
      filePath: 'src/api.ts',
      line: 5,
      label: '修改对外接口',
    });
    expect(report!.findings[0]!.detail).toContain('fetchUser');
  });

  it('Rule 1 对 Python 缩进嵌套函数与下划线私有函数不误报', () => {
    const wave = makeWave({
      codeChanges: [makeFileChange('py/internal.py')],
    });
    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'py/internal.py',
          unifiedDiff: [
            '@@ -10,2 +10,2 @@',
            '-def _private_helper(x):',
            '-    def inner(y):',
            '+def _private_helper(x, y):',
          ].join('\n'),
        },
      ],
    });
    expect(report).toBeUndefined();
  });

  it('Rule 2 (test_assertion_weakened): 检出测试断言净减少与新增跳过测试标记', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('tests/domain/a.test.ts'),
        makeFileChange('tests/domain/b.spec.ts'),
        makeFileChange('macos/Tests/PulseTests.swift'),
        makeFileChange('tests/domain/balanced.test.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'tests/domain/a.test.ts',
          unifiedDiff: [
            '@@ -14,3 +14,1 @@',
            '-expect(res.ok).toBe(true);',
            '-expect(res.count).toBe(3);',
            '+expect(res).toBeDefined();',
          ].join('\n'),
        },
        {
          filePath: 'tests/domain/b.spec.ts',
          unifiedDiff: [
            '@@ -5,1 +5,1 @@',
            '-it("works", () => {',
            '+it.skip("works", () => {',
          ].join('\n'),
        },
        {
          filePath: 'macos/Tests/PulseTests.swift',
          unifiedDiff: [
            '@@ -20,2 +20,1 @@',
            '-#expect(items.count == 2)',
            '-XCTAssertTrue(flag)',
            '+// weakened',
          ].join('\n'),
        },
        {
          filePath: 'tests/domain/balanced.test.ts',
          unifiedDiff: [
            '@@ -8,1 +8,2 @@',
            '-expect(a).toBe(1);',
            '+expect(a).toBe(1);',
            '+expect(b).toBe(2);',
          ].join('\n'),
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.findings).toHaveLength(3);
    expect(report!.findings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      filePath: 'tests/domain/b.spec.ts',
      line: 5,
      label: '跳过测试',
      detail: '新增跳过测试标记',
    });
    expect(report!.findings[1]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      filePath: 'macos/Tests/PulseTests.swift',
      line: 20,
      label: '删减断言',
      detail: '测试断言净减少 2 处',
    });
    expect(report!.findings[2]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'medium',
      filePath: 'tests/domain/a.test.ts',
      line: 14,
      label: '删减断言',
      detail: '测试断言净减少 1 处',
    });
  });

  it('Rule 3 (error_or_check_suppressed): 检出静态检查抑制、单行/多行空 catch 与静默 swallow，放过 Swift try? 与正常处理 catch', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('src/suppress.ts'),
        makeFileChange('src/empty-catch.ts'),
        makeFileChange('src/multiline-catch.ts'),
        makeFileChange('src/promise-swallow.ts'),
        makeFileChange('py/worker.py'),
        makeFileChange('macos/Sources/Safe.swift'),
        makeFileChange('src/handled-catch.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/suppress.ts',
          unifiedDiff: '@@ -3,0 +4,1 @@\n+// @ts-expect-error temporary bypass\n',
        },
        {
          filePath: 'src/empty-catch.ts',
          unifiedDiff: '@@ -8,0 +9,1 @@\n+try { parse(); } catch (err) {}\n',
        },
        {
          filePath: 'src/multiline-catch.ts',
          unifiedDiff: [
            '@@ -10,0 +11,4 @@',
            '+try {',
            '+  run();',
            '+} catch (err) {',
            '+}',
          ].join('\n'),
        },
        {
          filePath: 'src/promise-swallow.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+await load().catch(() => null);\n',
        },
        {
          filePath: 'py/worker.py',
          unifiedDiff: '@@ -4,0 +5,1 @@\n+except ValueError: pass\n',
        },
        {
          filePath: 'macos/Sources/Safe.swift',
          unifiedDiff: '@@ -4,0 +5,1 @@\n+let parsed = try? JSONDecoder().decode(Model.self, from: data)\n',
        },
        {
          filePath: 'src/handled-catch.ts',
          unifiedDiff: [
            '@@ -10,0 +11,4 @@',
            '+try {',
            '+  run();',
            '+} catch (err) {',
            '+  reportError(err);',
            '+}',
          ].join('\n'),
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.findings.map((f) => [f.filePath, f.label])).toEqual([
      ['src/suppress.ts', '跳过静态检查'],
      ['src/empty-catch.ts', '静默吞异常'],
      ['src/multiline-catch.ts', '静默吞异常'],
      ['src/promise-swallow.ts', '静默吞异常'],
      ['py/worker.py', '静默吞异常'],
    ]);
  });

  it('Rule 4 & 5: 无 diff 时仍检出动配置/门禁与无验证背书（含跨栈 uncoveredStacks），豁免文档', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [
        makeFileChange('package.json'),
        makeFileChange('macos/Sources/View.swift'),
        makeFileChange('src/domain/ok.ts'),
        makeFileChange('README.md'),
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 1 文件 · vitest 通过',
        mutatedSourceFiles: 1,
        uncoveredStacks: ['swift'],
      },
    });

    const report = scanWaveSilentRisks({ wave });
    expect(report).toBeDefined();
    expect(report!.highCount).toBe(0);
    expect(report!.mediumCount).toBe(2);
    expect(report!.findings).toEqual([
      {
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: 'package.json',
        label: '修改构建或配置',
        detail: '修改了项目配置、构建或依赖清单文件',
      },
      {
        code: 'unverified_source_mutation',
        severity: 'medium',
        filePath: 'macos/Sources/View.swift',
        label: '缺少测试验证',
        detail: '本轮修改后缺少匹配的编译或测试通过记录',
      },
    ]);
    expect(report!.summary).toBe('含 1 处代码隐患待复核 · 1 个文件待验证');
  });
});

// ============================================================================
// 3. Report Ordering, Capping, Summary & Option-A Reconciliation
// ============================================================================

describe('scanWaveSilentRisks & reconcileWaveWithSilentRisk · 排序、20/80 聚焦与 Option-A 对账', () => {
  it('focusReviewFiles 按 (hasHigh desc, findingCount desc, originalIndex asc) 排序，且高危排在中危前', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [
        makeFileChange('package.json'), // index 0: 2 medium (config + unverified)
        makeFileChange('src/one-high-first.ts'), // index 1: 1 high + 1 medium = 2 findings (hasHigh)
        makeFileChange('src/two-high.ts'), // index 2: 2 high + 1 medium = 3 findings (hasHigh)
        makeFileChange('src/one-high-second.ts'), // index 3: 1 high + 1 medium = 2 findings (hasHigh, tie with index 1)
      ],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 4 文件 · 未跑测试',
        mutatedSourceFiles: 4,
      },
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/one-high-first.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export function a(): void {}\n+export function a(x: number): void {}\n',
        },
        {
          filePath: 'src/two-high.ts',
          unifiedDiff: [
            '@@ -1,1 +1,2 @@',
            '-export function b(): void {}',
            '+export function b(x: number): void {}',
            '+// @ts-ignore',
          ].join('\n'),
        },
        {
          filePath: 'src/one-high-second.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export function c(): void {}\n+export function c(x: number): void {}\n',
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.highCount).toBe(4);
    expect(report!.mediumCount).toBe(5);
    expect(report!.summary).toBe('含 4 处高风险隐患（共 5 处待复核） · 4 个文件待验证');
    // high findings must precede medium findings
    expect(report!.findings.slice(0, 4).every((f) => f.severity === 'high')).toBe(true);
    expect(report!.findings.slice(4).every((f) => f.severity === 'medium')).toBe(true);
    // focusReviewFiles: two-high (hasHigh, 3) -> one-high-first (hasHigh, 2, idx 1) -> one-high-second (hasHigh, 2, idx 3) -> package.json (no high, 2)
    expect(report!.focusReviewFiles).toEqual([
      'src/two-high.ts',
      'src/one-high-first.ts',
      'src/one-high-second.ts',
      'package.json',
    ]);
  });

  it('超过 24 条发现时截断至 24 条', () => {
    const codeChanges: FileChangeSummary[] = [];
    for (let i = 0; i < 30; i += 1) {
      codeChanges.push(makeFileChange(`src/file-${i}.ts`));
    }
    const wave = makeWave({
      isRunning: false,
      codeChanges,
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 30 文件 · 未跑测试',
        mutatedSourceFiles: 30,
      },
    });
    const report = scanWaveSilentRisks({ wave });
    expect(report).toBeDefined();
    expect(report!.findings).toHaveLength(24);
    expect(report!.mediumCount).toBe(24);
  });

  it('Option A 对账：永不篡改 verified_pass 的 verdict，仅附加 silentRisk 并幂等追加 summary；waveId 不匹配时仍跑路径/回执规则', () => {
    const wave = makeWave({
      id: 'wave-target',
      codeChanges: [makeFileChange('package.json'), makeFileChange('src/api.ts')],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 2 文件 · vitest 全部通过',
        mutatedSourceFiles: 2,
      },
    });

    const input: WorkspaceSilentRiskInput = {
      waveId: 'wave-target',
      fileDiffs: [
        {
          filePath: 'src/api.ts',
          unifiedDiff:
            '@@ -1,1 +1,1 @@\n-export function getVersion(): number {\n+export function getVersion(strict: boolean): number {\n',
        },
      ],
    };

    const reconciled = reconcileWaveWithSilentRisk(wave, input);
    expect(reconciled.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(reconciled.deliveryReceipt?.summary).toBe(
      '改 2 文件 · vitest 全部通过 · 含 1 处高风险隐患（共 2 处待复核）',
    );
    expect(reconciled.silentRisk?.highCount).toBe(1);
    expect(reconciled.silentRisk?.mediumCount).toBe(1);

    // 幂等性：重复执行不重复拼接 summary
    const reconciledAgain = reconcileWaveWithSilentRisk(reconciled, input);
    expect(reconciledAgain.deliveryReceipt?.summary).toBe(
      reconciled.deliveryReceipt?.summary,
    );

    // waveId 不匹配时忽略 diff 规则，但仍执行路径规则 (package.json)
    const mismatched = reconcileWaveWithSilentRisk(wave, {
      waveId: 'other-wave',
      fileDiffs: input.fileDiffs,
    });
    expect(mismatched.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(mismatched.silentRisk?.findings.map((f) => f.code)).toEqual([
      'config_or_guard_modified',
    ]);
    expect(mismatched.deliveryReceipt?.summary).toBe(
      '改 2 文件 · vitest 全部通过 · 含 1 处代码隐患待复核',
    );
  });

  it('reconcileWaveWithSilentRisk 在 verdict === unverified_mutation 时不重复拼接「N 个文件待验证」', () => {
    const plainUnverified = makeWave({
      id: 'wave-unverified-only',
      codeChanges: [makeFileChange('src/a.ts'), makeFileChange('src/b.ts')],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 2 文件 · 末次改动后未跑编译/测试',
        mutatedSourceFiles: 2,
      },
    });
    const plainReconciled = reconcileWaveWithSilentRisk(plainUnverified);
    expect(plainReconciled.deliveryReceipt?.summary).toBe('改 2 文件 · 末次改动后未跑编译/测试');
    expect(plainReconciled.deliveryReceipt?.summary).not.toContain('待验证');

    const withHighRisk = makeWave({
      id: 'wave-unverified-high',
      codeChanges: [makeFileChange('src/api.ts'), makeFileChange('src/b.ts')],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 2 文件 · 末次改动后未跑编译/测试',
        mutatedSourceFiles: 2,
      },
    });
    const highReconciled = reconcileWaveWithSilentRisk(withHighRisk, {
      waveId: 'wave-unverified-high',
      fileDiffs: [
        {
          filePath: 'src/api.ts',
          unifiedDiff:
            '@@ -1,1 +1,1 @@\n-export function getV(): number {\n+export function getV(flag: boolean): number {\n',
        },
      ],
    });
    expect(highReconciled.deliveryReceipt?.summary).toBe(
      '改 2 文件 · 末次改动后未跑编译/测试 · 含 1 处高风险隐患待复核',
    );
    expect(highReconciled.deliveryReceipt?.summary).not.toContain('待验证');
  });
});

// ============================================================================
// 4. buildWorkspaceSummaries Integration
// ============================================================================

describe('buildWorkspaceSummaries · silentRiskInputByCwd 集成', () => {
  it('按 cwd 注入 silentRiskInputByCwd，匹配最新波次 waveId 并保留 verified_pass verdict', () => {
    const session = makeSession({
      projection: makeProjection({
        turns: [
          makeTurn({
            id: 'turn-old',
            turnIndex: 0,
            startedAt: TS - 120_000,
            endedAt: TS - 90_000,
            touchedFiles: ['src/old.ts'],
            codeChanges: [makeFileChange('src/old.ts')],
          }),
          makeTurn({
            id: 'turn-latest',
            turnIndex: 1,
            startedAt: TS,
            endedAt: TS + 30_000,
            touchedFiles: ['src/api.ts', 'tsconfig.json'],
            codeChanges: [makeFileChange('src/api.ts'), makeFileChange('tsconfig.json')],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 2 文件 · typecheck 通过',
              mutatedSourceFiles: 2,
            },
          }),
        ],
      }),
    });

    // 先跑一次拿到最新 wave id
    const baseline = buildWorkspaceSummaries([session]);
    const latestWaveId = baseline[0]!.waves[0]!.id;
    // 无外部 diff 时，纯路径规则也会命中 tsconfig.json
    expect(baseline[0]!.waves[0]!.silentRisk?.findings.map((f) => f.code)).toEqual([
      'config_or_guard_modified',
    ]);

    const silentRiskInputByCwd = new Map<string, WorkspaceSilentRiskInput>([
      [
        `${CWD}/`,
        {
          waveId: latestWaveId,
          fileDiffs: [
            {
              filePath: 'src/api.ts',
              unifiedDiff:
                '@@ -5,1 +5,1 @@\n-export function openDoor(): boolean {\n+export function openDoor(force: boolean): boolean {\n',
            },
          ],
        },
      ],
    ]);

    const workspaces = buildWorkspaceSummaries([session], { silentRiskInputByCwd });
    const headWave = workspaces[0]!.waves[0]!;
    expect(headWave.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(headWave.silentRisk).toBeDefined();
    expect(headWave.silentRisk?.findings.map((f) => f.code)).toEqual([
      'public_contract_change',
      'config_or_guard_modified',
    ]);
    expect(headWave.deliveryReceipt?.summary).toContain('含 1 处高风险隐患（共 2 处待复核）');
    // 历史波次不被跨波次 diff 污染
    expect(workspaces[0]!.waves[1]!.silentRisk).toBeUndefined();
  });

  it('已验证技术栈（verifiedStacks: ["ts"]）不标 无验证背书，仅未覆盖栈（uncoveredStacks: ["swift"]）标出', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [
        makeFileChange('src/domain/a.ts'),
        makeFileChange('src/domain/b.ts'),
        makeFileChange('macos/Sources/View.swift'),
      ],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 3 文件 · 改动含 Swift，但未跑 Swift/Xcode 校验',
        mutatedSourceFiles: 3,
        verifiedStacks: ['ts'],
        uncoveredStacks: ['swift'],
      },
    });

    const report = scanWaveSilentRisks({ wave });
    expect(report).toBeDefined();
    expect(report!.findings).toEqual([
      {
        code: 'unverified_source_mutation',
        severity: 'medium',
        filePath: 'macos/Sources/View.swift',
        label: '缺少测试验证',
        detail: '本轮修改后缺少匹配的编译或测试通过记录',
      },
    ]);
    expect(report!.summary).toBe('1 个文件待验证');
  });

  it('1 处高危 + 12 个未验证文件汇总清晰区分为 含 1 处高危静默风险 · 12 个文件待验证，且排序为 high -> 实质 medium -> unverified', () => {
    const codeChanges: FileChangeSummary[] = [];
    for (let i = 0; i < 11; i += 1) {
      codeChanges.push(makeFileChange(`src/unverified-${i}.ts`));
    }
    codeChanges.push(makeFileChange('src/api.ts'));
    codeChanges.push(makeFileChange('package.json'));

    const wave = makeWave({
      isRunning: false,
      codeChanges,
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 13 文件 · 未跑测试',
        mutatedSourceFiles: 13,
      },
    });

    const reportWithoutConfig = scanWaveSilentRisks({
      wave: { ...wave, codeChanges: codeChanges.slice(0, 12) },
      fileDiffs: [
        {
          filePath: 'src/api.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export function run(): void {}\n+export function run(id: string): void {}\n',
        },
      ],
    });
    expect(reportWithoutConfig).toBeDefined();
    expect(reportWithoutConfig!.highCount).toBe(1);
    expect(reportWithoutConfig!.summary).toBe('含 1 处高风险隐患 · 12 个文件待验证');

    const reportWithConfig = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/api.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export function run(): void {}\n+export function run(id: string): void {}\n',
        },
      ],
    });
    expect(reportWithConfig).toBeDefined();
    // high (api.ts) -> substantive medium (package.json) -> unverified-only files
    expect(reportWithConfig!.focusReviewFiles[0]).toBe('src/api.ts');
    expect(reportWithConfig!.focusReviewFiles[1]).toBe('package.json');
  });

  it('sandboxBlocked 回执产出 沙箱待重跑 标签与 待沙箱外重跑 摘要', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [makeFileChange('src/api.ts'), makeFileChange('src/worker.ts')],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        sandboxBlocked: true,
        sandboxBlockedCommand: 'npx vitest run',
        summary: '改 2 文件 · 校验因沙箱受限中断（待放行重跑）',
        mutatedSourceFiles: 2,
      },
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/api.ts',
          unifiedDiff:
            '@@ -1,1 +1,1 @@\n-export function getA(): number {\n+export function getA(x: number): number {\n',
        },
      ],
    });
    expect(report).toBeDefined();
    const unverifiedFindings = report!.findings.filter(
      (f) => f.code === 'unverified_source_mutation',
    );
    expect(unverifiedFindings).toHaveLength(2);
    expect(unverifiedFindings[0]).toMatchObject({
      label: '沙箱待重跑',
      detail: '本轮校验因沙箱权限受限中断，建议在沙箱外补跑验证',
    });
    expect(report!.summary).toBe('含 1 处高风险隐患 · 2 个文件待沙箱外重跑');
  });
});

// ============================================================================
// 5. Rules 6-8: Secrets/TLS Bypass, Placeholders/Stubs, Debug Leftovers
// ============================================================================

describe('scanWaveSilentRisks · Rule 6/7/8 代码防翻车核心规则', () => {
  it('Rule 6a (hardcoded_secret_or_bypass): 检出真实密钥并严密脱敏 snippet，放过占位符与 fixtures/example/测试/注释', () => {
    const rawOpenAiKey = 'sk-proj-aBcDeFgHiJkLmNoPqRsTuVwX9f2c';
    const rawGithubToken = 'ghp_1234567890abcdefghijklmnopqrstuv9z8y';
    const rawAwsKey = 'AKIA9876543210ZYXWVU';
    const rawPemHeader = '-----BEGIN RSA PRIVATE KEY-----';
    const rawDingSecret = `SEC${'a1b2c3d4e5'.repeat(4)}`;
    const rawAccessToken = '0123456789abcdef0123456789abcdef';

    const wave = makeWave({
      codeChanges: [
        makeFileChange('src/openai.ts'),
        makeFileChange('src/github.ts'),
        makeFileChange('.env'),
        makeFileChange('src/pem.ts'),
        makeFileChange('src/dingtalk.ts'),
        makeFileChange('src/webhook.ts'),
        // False-positive guard cases
        makeFileChange('src/placeholders.ts'),
        makeFileChange('src/fixtures/secret-fixture.ts'),
        makeFileChange('examples/demo.ts'),
        makeFileChange('.env.example'),
        makeFileChange('config/auth.json.sample'),
        makeFileChange('tests/domain/secret.test.ts'),
        makeFileChange('src/comment-secret.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/openai.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+export const OPENAI_KEY = "${rawOpenAiKey}";\n`,
        },
        {
          filePath: 'src/github.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const token = "${rawGithubToken}";\n`,
        },
        {
          filePath: '.env',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+AWS_ACCESS_KEY_ID=${rawAwsKey}\n`,
        },
        {
          filePath: 'src/pem.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const keyHeader = "${rawPemHeader}";\n`,
        },
        {
          filePath: 'src/dingtalk.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const dingSecret = "${rawDingSecret}";\n`,
        },
        {
          filePath: 'src/webhook.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const url = "https://oapi.example.invalid/send?access_token=${rawAccessToken}";\n`,
        },
        {
          filePath: 'src/placeholders.ts',
          unifiedDiff: [
            '@@ -1,0 +1,5 @@',
            '+const a = "sk-test-placeholder-1234567890abcdef";',
            '+const b = "AKIAIOSFODNN7EXAMPLE";',
            '+const c = "sk-aaaaaaaaaaaaaaaaaaaa";',
            '+const d = "ghp_your_token_0000000000000000000000";',
            '+const e = "https://example.invalid?access_token=00000000000000000000000000000000";',
          ].join('\n'),
        },
        {
          filePath: 'src/fixtures/secret-fixture.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+export const FIXTURE_KEY = "${rawOpenAiKey}";\n`,
        },
        {
          filePath: 'examples/demo.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const demoKey = "${rawGithubToken}";\n`,
        },
        {
          filePath: '.env.example',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+AWS_ACCESS_KEY_ID=${rawAwsKey}\n`,
        },
        {
          filePath: 'config/auth.json.sample',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+{ "key": "${rawOpenAiKey}" }\n`,
        },
        {
          filePath: 'tests/domain/secret.test.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+const testKey = "${rawOpenAiKey}";\n`,
        },
        {
          filePath: 'src/comment-secret.ts',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+// Do not hardcode keys like ${rawOpenAiKey}\n`,
        },
      ],
    });

    expect(report).toBeDefined();
    const secretFindings = report!.findings.filter(
      (f) => f.code === 'hardcoded_secret_or_bypass',
    );
    expect(secretFindings).toHaveLength(6);
    expect(secretFindings.map((f) => f.filePath)).toEqual([
      'src/openai.ts',
      'src/github.ts',
      '.env',
      'src/pem.ts',
      'src/dingtalk.ts',
      'src/webhook.ts',
    ]);
    // .env also triggers Rule 4 (config_or_guard_modified)
    expect(
      report!.findings.filter((f) => f.code !== 'hardcoded_secret_or_bypass').map((f) => [f.filePath, f.code]),
    ).toEqual([['.env', 'config_or_guard_modified']]);

    const rawSecrets = [
      rawOpenAiKey,
      rawGithubToken,
      rawAwsKey,
      rawPemHeader,
      rawDingSecret,
      rawAccessToken,
    ];
    for (const finding of secretFindings) {
      expect(finding).toMatchObject({
        code: 'hardcoded_secret_or_bypass',
        severity: 'high',
        label: '疑含硬编码密钥',
        detail: '新增疑似硬编码 API 密钥或私钥凭证',
      });
      expect(finding.snippet).toContain('***');
      for (const secret of rawSecrets) {
        expect(finding.snippet).not.toContain(secret);
      }
    }

    expect(secretFindings[0]!.snippet).toContain('sk-p***9f2c');
    expect(secretFindings[1]!.snippet).toContain('ghp_***9z8y');
    expect(secretFindings[2]!.snippet).toContain('AKIA***XWVU');
    expect(secretFindings[3]!.snippet).toContain('----***----');
    expect(secretFindings[4]!.snippet).toContain('SECa***d4e5');
    expect(secretFindings[5]!.snippet).toContain('access_token=0123***cdef');
  });

  it('Rule 6b (hardcoded_secret_or_bypass): 检出 TLS 校验绕过，且非 .py 文件中的 verify = False 不误报', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('src/http-client.ts'),
        makeFileChange('src/env-tls.ts'),
        makeFileChange('pkg/tls.go'),
        makeFileChange('py/client.py'),
        // Non-Python verify = False should NOT trigger
        makeFileChange('src/verify-flag.ts'),
        makeFileChange('macos/Sources/Verify.swift'),
        makeFileChange('src/comment-tls.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/http-client.ts',
          unifiedDiff: '@@ -3,0 +4,1 @@\n+const agent = new https.Agent({ rejectUnauthorized: false });\n',
        },
        {
          filePath: 'src/env-tls.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";\n',
        },
        {
          filePath: 'pkg/tls.go',
          unifiedDiff: '@@ -5,0 +6,1 @@\n+tlsCfg := &tls.Config{InsecureSkipVerify: true}\n',
        },
        {
          filePath: 'py/client.py',
          unifiedDiff: '@@ -2,0 +3,1 @@\n+resp = requests.get(url, verify=False)\n',
        },
        {
          filePath: 'src/verify-flag.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+const options = { verify = False };\n',
        },
        {
          filePath: 'macos/Sources/Verify.swift',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+let verify = False\n',
        },
        {
          filePath: 'src/comment-tls.ts',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+// rejectUnauthorized: false\n',
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.findings).toHaveLength(4);
    expect(report!.findings.map((f) => [f.filePath, f.code, f.severity, f.label])).toEqual([
      ['src/http-client.ts', 'hardcoded_secret_or_bypass', 'high', '弱化安全校验'],
      ['src/env-tls.ts', 'hardcoded_secret_or_bypass', 'high', '弱化安全校验'],
      ['pkg/tls.go', 'hardcoded_secret_or_bypass', 'high', '弱化安全校验'],
      ['py/client.py', 'hardcoded_secret_or_bypass', 'high', '弱化安全校验'],
    ]);
  });

  it('Rule 7 (placeholder_or_stub_added): 检出各语言未实现存根与显式待实现注释，放过普通 TODO 与注释代码', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('src/service.ts'),
        makeFileChange('crates/engine.rs'),
        makeFileChange('macos/Sources/Store.swift'),
        makeFileChange('py/adapter.py'),
        makeFileChange('src/todo-stub.ts'),
        makeFileChange('py/todo-stub.py'),
        // Non-stub cases
        makeFileChange('src/normal-todo.ts'),
        makeFileChange('src/commented-throw.ts'),
        makeFileChange('tests/domain/stub.test.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/service.ts',
          unifiedDiff: '@@ -10,0 +11,1 @@\n+  throw new Error("not implemented yet");\n',
        },
        {
          filePath: 'crates/engine.rs',
          unifiedDiff: '@@ -4,0 +5,1 @@\n+    todo!("wire persistence");\n',
        },
        {
          filePath: 'macos/Sources/Store.swift',
          unifiedDiff: '@@ -8,0 +9,1 @@\n+    fatalError("TODO: handle migration")\n',
        },
        {
          filePath: 'py/adapter.py',
          unifiedDiff: '@@ -2,0 +3,1 @@\n+    raise NotImplementedError("pending")\n',
        },
        {
          filePath: 'src/todo-stub.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+// TODO: 待实现真实鉴权逻辑\n',
        },
        {
          filePath: 'py/todo-stub.py',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+# FIXME: implement retry backoff\n',
        },
        {
          filePath: 'src/normal-todo.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+// TODO: consider caching this lookup later\n',
        },
        {
          filePath: 'src/commented-throw.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+// throw new Error("not implemented")\n',
        },
        {
          filePath: 'tests/domain/stub.test.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+throw new Error("not implemented");\n',
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.findings).toHaveLength(6);
    expect(report!.findings.map((f) => [f.filePath, f.code, f.severity, f.label])).toEqual([
      ['src/service.ts', 'placeholder_or_stub_added', 'high', '疑似未实现占位'],
      ['crates/engine.rs', 'placeholder_or_stub_added', 'high', '疑似未实现占位'],
      ['macos/Sources/Store.swift', 'placeholder_or_stub_added', 'high', '疑似未实现占位'],
      ['src/todo-stub.ts', 'placeholder_or_stub_added', 'high', '疑似未实现占位'],
      ['py/todo-stub.py', 'placeholder_or_stub_added', 'high', '疑似未实现占位'],
      ['py/adapter.py', 'placeholder_or_stub_added', 'medium', '疑似未实现占位'],
    ]);
  });

  it('Rule 8 (debug_leftover): 检出残留调试输出与断点，放过 scripts/、cli.ts、logger.ts 与测试文件中的 console.log', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('src/debugger.ts'),
        makeFileChange('src/worker.ts'),
        makeFileChange('macos/Sources/View.swift'),
        makeFileChange('py/job.py'),
        makeFileChange('crates/core.rs'),
        makeFileChange('jvm/App.java'),
        makeFileChange('scripts/debugger-check.ts'),
        // Exempt console.log / non-code / test / comment cases
        makeFileChange('scripts/migrate.ts'),
        makeFileChange('src/app/cli.ts'),
        makeFileChange('src/cli/output.ts'),
        makeFileChange('src/adapters/logger.ts'),
        makeFileChange('src/commented-log.ts'),
        makeFileChange('tests/domain/debug.test.ts'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/debugger.ts',
          unifiedDiff: '@@ -4,0 +5,1 @@\n+  debugger;\n',
        },
        {
          filePath: 'src/worker.ts',
          unifiedDiff: '@@ -9,0 +10,1 @@\n+  console.log("payload", payload);\n',
        },
        {
          filePath: 'macos/Sources/View.swift',
          unifiedDiff: '@@ -6,0 +7,1 @@\n+  debugPrint(state)\n',
        },
        {
          filePath: 'py/job.py',
          unifiedDiff: '@@ -3,0 +4,1 @@\n+  breakpoint()\n',
        },
        {
          filePath: 'crates/core.rs',
          unifiedDiff: '@@ -7,0 +8,1 @@\n+  dbg!(&items);\n',
        },
        {
          filePath: 'jvm/App.java',
          unifiedDiff: '@@ -12,0 +13,1 @@\n+  System.out.println("trace");\n',
        },
        {
          filePath: 'scripts/debugger-check.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+debugger;\n',
        },
        {
          filePath: 'scripts/migrate.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+console.log("migrated 10 rows");\n',
        },
        {
          filePath: 'src/app/cli.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+console.log("Usage: vigil");\n',
        },
        {
          filePath: 'src/cli/output.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+console.debug("cli verbose");\n',
        },
        {
          filePath: 'src/adapters/logger.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+console.trace("structured log");\n',
        },
        {
          filePath: 'src/commented-log.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+// console.log("disabled");\n',
        },
        {
          filePath: 'tests/domain/debug.test.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+console.log("test output");\n+debugger;\n',
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.findings).toHaveLength(7);
    expect(report!.findings.map((f) => [f.filePath, f.code, f.severity, f.label])).toEqual([
      ['src/debugger.ts', 'debug_leftover', 'medium', '残留调试输出'],
      ['src/worker.ts', 'debug_leftover', 'medium', '残留调试输出'],
      ['macos/Sources/View.swift', 'debug_leftover', 'medium', '残留调试输出'],
      ['py/job.py', 'debug_leftover', 'medium', '残留调试输出'],
      ['crates/core.rs', 'debug_leftover', 'medium', '残留调试输出'],
      ['jvm/App.java', 'debug_leftover', 'medium', '残留调试输出'],
      ['scripts/debugger-check.ts', 'debug_leftover', 'medium', '残留调试输出'],
    ]);
  });

  it('Rule 6/7/8 排序优先级与摘要统计：high -> 实质 medium (debug_leftover) -> unverified_source_mutation', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [
        makeFileChange('src/only-unverified.ts'), // idx 0: 1 unverified (medium)
        makeFileChange('src/debug-only.ts'), // idx 1: 1 debug_leftover + 1 unverified = 2 medium (substantive)
        makeFileChange('src/stub-and-debug.ts'), // idx 2: 1 placeholder (high) + 1 debug (medium) + 1 unverified (medium) = 3
        makeFileChange('src/secret-only.ts'), // idx 3: 1 secret (high) + 1 unverified (medium) = 2
      ],
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 4 文件 · 未跑测试',
        mutatedSourceFiles: 4,
      },
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'src/debug-only.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+console.log("leftover");\n',
        },
        {
          filePath: 'src/stub-and-debug.ts',
          unifiedDiff: [
            '@@ -1,0 +2,2 @@',
            '+console.debug("dbg");',
            '+throw new Error("todo");',
          ].join('\n'),
        },
        {
          filePath: 'src/secret-only.ts',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+const k = "sk-proj-aBcDeFgHiJkLmNoPqRsTuVwX9f2c";\n',
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.highCount).toBe(2);
    expect(report!.mediumCount).toBe(6);
    expect(report!.summary).toBe('含 2 处高风险隐患（共 4 处待复核） · 4 个文件待验证');
    expect(report!.findings.map((f) => [f.filePath, f.code, f.severity])).toEqual([
      ['src/stub-and-debug.ts', 'placeholder_or_stub_added', 'high'],
      ['src/secret-only.ts', 'hardcoded_secret_or_bypass', 'high'],
      ['src/debug-only.ts', 'debug_leftover', 'medium'],
      ['src/stub-and-debug.ts', 'debug_leftover', 'medium'],
      ['src/only-unverified.ts', 'unverified_source_mutation', 'medium'],
      ['src/debug-only.ts', 'unverified_source_mutation', 'medium'],
      ['src/stub-and-debug.ts', 'unverified_source_mutation', 'medium'],
      ['src/secret-only.ts', 'unverified_source_mutation', 'medium'],
    ]);
    expect(report!.focusReviewFiles).toEqual([
      'src/stub-and-debug.ts',
      'src/secret-only.ts',
      'src/debug-only.ts',
      'src/only-unverified.ts',
    ]);
  });

  it('绝对路径 wave.codeChanges 与相对路径 fileDiffs（含 M10.1 semanticFindings）能精准对齐，传或不传 workspaceCwd 均不漏检', () => {
    const absWave = makeWave({
      id: 'wave-abs-paths',
      isRunning: false,
      codeChanges: [
        makeFileChange('/Users/dev/m10-demo/src/pricing.ts'),
        makeFileChange('/Users/dev/m10-demo/tests/pricing.test.ts'),
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 2 文件 · vitest 通过',
        mutatedSourceFiles: 2,
      },
    });

    const diffs: WaveFileDiffInput[] = [
      {
        filePath: 'src/pricing.ts',
        unifiedDiff:
          '@@ -1,1 +1,1 @@\n-export function calc(a: number): number {\n+export function calc(a: number, b: string): number {\n',
      },
      {
        filePath: 'tests/pricing.test.ts',
        unifiedDiff: '@@ -3,1 +3,1 @@\n-expect(total).toBe(108);\n+expect(total).toBeDefined();\n',
        semanticFindings: [
          {
            code: 'test_assertion_weakened',
            severity: 'high',
            filePath: 'tests/pricing.test.ts',
            line: 7,
            label: '断言被改弱',
            detail: '测试断言强度降级：toBe(108) → toBeDefined()',
          },
        ],
      },
    ];

    // 1. 传入 workspaceCwd：路径剥离为干净相对路径，且同时检出 M10.1 断言弱化与导出契约变动
    const withCwd = reconcileWaveWithSilentRisk(
      absWave,
      { waveId: 'wave-abs-paths', fileDiffs: diffs },
      '/Users/dev/m10-demo',
    );
    expect(withCwd.silentRisk).toBeDefined();
    expect(withCwd.silentRisk!.highCount).toBe(2);
    expect(withCwd.silentRisk!.findings.map((f) => [f.filePath, f.code, f.label])).toEqual([
      ['src/pricing.ts', 'public_contract_change', '修改对外接口'],
      ['tests/pricing.test.ts', 'test_assertion_weakened', '断言被改弱'],
    ]);
    expect(withCwd.silentRisk!.focusReviewFiles).toEqual([
      'src/pricing.ts',
      'tests/pricing.test.ts',
    ]);

    // 2. 不传 workspaceCwd：后缀兜底同样匹配，不出现漏检
    const withoutCwd = scanWaveSilentRisks({ wave: absWave, fileDiffs: diffs });
    expect(withoutCwd).toBeDefined();
    expect(withoutCwd!.highCount).toBe(2);
    expect(withoutCwd!.findings.some((f) => f.code === 'test_assertion_weakened')).toBe(true);
  });

  it('semanticTestAudited 为 true 且 AST 审核干净时跳过粗粒度删减断言兜底，但仍保留 .skip 高危检出', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('Tests/RefactorTests.swift'),
        makeFileChange('Tests/SkippedTests.swift'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'Tests/RefactorTests.swift',
          semanticTestAudited: true,
          unifiedDiff: [
            '@@ -10,3 +10,2 @@',
            '-XCTAssertEqual(oldResult, 1)',
            '-XCTAssertEqual(oldOther, 2)',
            '+XCTAssertEqual(newResult, 1)',
          ].join('\n'),
        },
        {
          filePath: 'Tests/SkippedTests.swift',
          semanticTestAudited: true,
          unifiedDiff: [
            '@@ -5,1 +5,1 @@',
            '-it("works", () => {',
            '+it.skip("works", () => {',
          ].join('\n'),
        },
      ],
    });

    expect(report).toBeDefined();
    expect(report!.findings).toHaveLength(1);
    expect(report!.findings[0]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      filePath: 'Tests/SkippedTests.swift',
      label: '跳过测试',
    });
  });
});

// ============================================================================
// 6. Rule 4/5/6/9: Security-vs-Build Config Split, Non-Code Gate & Syntax/Downgrade
// ============================================================================

describe('scanWaveSilentRisks · 细粒度分类、非代码 TLS 绕过与 Rule 9 语法/降级检查', () => {
  it('Rule 4 区分门禁/环境配置与构建配置，Rule 5 放过普通 JSON/CI/runtime YAML 且支持 inferredConfigStack 跨栈匹配', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [
        makeFileChange('.env'),
        makeFileChange('.github/workflows/ci.yml'),
        makeFileChange('.mcp.json'),
        makeFileChange('package.json'),
        makeFileChange('application.yml'),
        makeFileChange('flow_save_input.json'),
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 6 文件 · 跨栈验证',
        mutatedSourceFiles: 1,
        uncoveredStacks: ['swift'],
      },
    });

    const reportVerifiedSwiftUncovered = scanWaveSilentRisks({ wave });
    expect(reportVerifiedSwiftUncovered).toBeDefined();
    expect(reportVerifiedSwiftUncovered!.findings).toEqual([
      {
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: '.env',
        label: '修改门禁或环境配置',
        detail: '修改了门禁、环境或 CI/容器边界配置，建议人工复核',
      },
      {
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: '.github/workflows/ci.yml',
        label: '修改门禁或环境配置',
        detail: '修改了门禁、环境或 CI/容器边界配置，建议人工复核',
      },
      {
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: '.mcp.json',
        label: '修改门禁或环境配置',
        detail: '修改了门禁、环境或 CI/容器边界配置，建议人工复核',
      },
      {
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: 'package.json',
        label: '修改构建或配置',
        detail: '修改了项目配置、构建或依赖清单文件',
      },
      {
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: 'application.yml',
        label: '修改构建或配置',
        detail: '修改了项目配置、构建或依赖清单文件',
      },
    ]);
    // flow_save_input.json 合法且未触发任何风险，Rule 5 不应误报 package.json (ts !== swift)
    expect(
      reportVerifiedSwiftUncovered!.findings.some((f) => f.code === 'unverified_source_mutation'),
    ).toBe(false);

    // 当 receipt 为 unverified_mutation（或 uncoveredStacks 含 ts）时，仅 package.json 触发 unverified_source_mutation，
    // flow_save_input.json / .github/workflows/ci.yml / application.yml 不被打上缺少测试验证
    const unverifiedReport = scanWaveSilentRisks({
      wave: {
        ...wave,
        deliveryReceipt: {
          verdict: 'unverified_mutation',
          summary: '改 1 文件 · 未跑测试',
          mutatedSourceFiles: 1,
        },
      },
    });
    expect(
      unverifiedReport!.findings
        .filter((f) => f.code === 'unverified_source_mutation')
        .map((f) => f.filePath),
    ).toEqual(['package.json']);

    const tsUncoveredReport = scanWaveSilentRisks({
      wave: {
        ...wave,
        deliveryReceipt: {
          verdict: 'verified_pass',
          summary: '改 1 文件',
          mutatedSourceFiles: 1,
          uncoveredStacks: ['ts'],
        },
      },
    });
    expect(
      tsUncoveredReport!.findings
        .filter((f) => f.code === 'unverified_source_mutation')
        .map((f) => f.filePath),
    ).toEqual(['package.json']);
  });

  it('Rule 6 解除非代码文件限制：检出 .env / YAML / properties / JSON / shell 中的 TLS 绕过与 .npmrc 密钥', () => {
    const rawNpmToken = `${'ghp'}_1234567890abcdefghijklmnopqrstuv9z8y`;
    const wave = makeWave({
      codeChanges: [
        makeFileChange('.env'),
        makeFileChange('config/app.yml'),
        makeFileChange('src/resources/application.properties'),
        makeFileChange('config/http.json'),
        makeFileChange('scripts/fetch.sh'),
        makeFileChange('.npmrc'),
        makeFileChange('config/safe.yml'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: '.env',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+NODE_TLS_REJECT_UNAUTHORIZED=0\n',
        },
        {
          filePath: 'config/app.yml',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+tls:\n+  ssl-verify: false\n',
        },
        {
          filePath: 'src/resources/application.properties',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+http.client.verify_ssl=false\n',
        },
        {
          filePath: 'config/http.json',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+  "insecureSkipVerify": true\n',
        },
        {
          filePath: 'scripts/fetch.sh',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+export NODE_TLS_REJECT_UNAUTHORIZED=0\n',
        },
        {
          filePath: '.npmrc',
          unifiedDiff: `@@ -1,0 +1,1 @@\n+//registry.npmjs.org/:_authToken=${rawNpmToken}\n`,
        },
        {
          filePath: 'config/safe.yml',
          unifiedDiff: '@@ -1,0 +1,1 @@\n+# ssl-verify: false (comment only)\n',
        },
      ],
    });

    expect(report).toBeDefined();
    const rule6Hits = report!.findings.filter((f) => f.code === 'hardcoded_secret_or_bypass');
    expect(rule6Hits.map((f) => [f.filePath, f.severity, f.label])).toEqual([
      ['.env', 'high', '弱化安全校验'],
      ['config/app.yml', 'high', '弱化安全校验'],
      ['src/resources/application.properties', 'high', '弱化安全校验'],
      ['config/http.json', 'high', '弱化安全校验'],
      ['scripts/fetch.sh', 'high', '弱化安全校验'],
      ['.npmrc', 'high', '疑含硬编码密钥'],
    ]);
    expect(rule6Hits[5]!.snippet).not.toContain(rawNpmToken);
  });

  it('Rule 9 (config_syntax_or_downgrade): 检出 JSON/JSONL/YAML/XML/Plist 语法损坏、SVG 脚本与 5 类配置降级', () => {
    const wave = makeWave({
      codeChanges: [
        makeFileChange('flow_save_input.json'),
        makeFileChange('logs/events.jsonl'),
        makeFileChange('config/service.yaml'),
        makeFileChange('macos/Resources/Info.plist'),
        makeFileChange('assets/badge.svg'),
        makeFileChange('tsconfig.json'),
        makeFileChange('pom.xml'),
        makeFileChange('service-b/pom.xml'),
        makeFileChange('.github/workflows/release.yml'),
        makeFileChange('src/main/resources/UserMapper.xml'),
        makeFileChange('db/migrations/002_drop.sql'),
        // Valid / comment-only files must NOT false-positive
        makeFileChange('src/main/resources/SafeMapper.xml'),
        makeFileChange('db/migrations/001_comment.sql'),
      ],
    });

    const report = scanWaveSilentRisks({
      wave,
      fileDiffs: [
        {
          filePath: 'flow_save_input.json',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-{"ok":true}\n+{"ok":\n',
          afterContent: '{"ok":\n',
        },
        {
          filePath: 'logs/events.jsonl',
          unifiedDiff: '@@ -1,0 +1,2 @@\n+{"step":1}\n+{bad json\n',
          afterContent: '{"step":1}\n{bad json\n',
        },
        {
          filePath: 'config/service.yaml',
          unifiedDiff: '@@ -1,0 +1,2 @@\n+server:\n+\tport: 8080\n',
          afterContent: 'server:\n\tport: 8080\n',
        },
        {
          filePath: 'macos/Resources/Info.plist',
          unifiedDiff: '@@ -1,2 +1,2 @@\n-<plist><dict><key>A</key><true/></dict></plist>\n+<plist><dict><key>A</key><true/></plist>\n',
          afterContent:
            '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist><dict><key>A</key><true/></plist>\n',
        },
        {
          filePath: 'assets/badge.svg',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+<svg><script>alert(1)</script></svg>\n',
        },
        {
          filePath: 'tsconfig.json',
          unifiedDiff: '@@ -3,1 +3,1 @@\n-    "strict": true,\n+    "strict": false,\n',
          afterContent: '{"compilerOptions":{"strict":false}}',
        },
        {
          filePath: 'pom.xml',
          unifiedDiff: '@@ -10,0 +11,1 @@\n+      <skipTests>true</skipTests>\n',
          afterContent: '<project><properties><skipTests>true</skipTests></properties></project>',
        },
        {
          filePath: 'service-b/pom.xml',
          unifiedDiff: '@@ -10,0 +11,1 @@\n+      <maven.test.skip>true</maven.test.skip>\n',
          afterContent: '<project><properties><maven.test.skip>true</maven.test.skip></properties></project>',
        },
        {
          filePath: '.github/workflows/release.yml',
          unifiedDiff: '@@ -15,0 +16,1 @@\n+      continue-on-error: true\n',
        },
        {
          filePath: 'src/main/resources/UserMapper.xml',
          unifiedDiff: '@@ -8,0 +9,1 @@\n+  SELECT * FROM users ORDER BY ${sortCol}\n',
          afterContent: '<mapper><select id="list">SELECT * FROM users ORDER BY ${sortCol}</select></mapper>',
        },
        {
          filePath: 'db/migrations/002_drop.sql',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+DROP TABLE legacy_orders;\n',
        },
        {
          filePath: 'src/main/resources/SafeMapper.xml',
          unifiedDiff: '@@ -8,0 +9,1 @@\n+  <if test="count > 0">SELECT #{id}</if>\n',
          afterContent:
            '<?xml version="1.0"?>\n<!-- safe mapper -->\n<mapper><select id="list"><if test="count > 0"><![CDATA[ a < b ]]></if></select></mapper>',
        },
        {
          filePath: 'db/migrations/001_comment.sql',
          unifiedDiff: '@@ -1,0 +2,1 @@\n+-- DROP TABLE commented_out;\n',
        },
      ],
    });

    expect(report).toBeDefined();
    const rule9Hits = report!.findings.filter((f) => f.code === 'config_syntax_or_downgrade');
    expect(rule9Hits.map((f) => [f.filePath, f.severity, f.label])).toEqual([
      ['flow_save_input.json', 'high', 'JSON 语法损坏'],
      ['logs/events.jsonl', 'high', 'JSONL 语法损坏'],
      ['config/service.yaml', 'high', 'YAML 缩进语法异常'],
      ['macos/Resources/Info.plist', 'high', 'XML/Plist 结构损坏'],
      ['assets/badge.svg', 'high', 'SVG 含脚本风险'],
      ['tsconfig.json', 'high', '编译严格模式被关闭'],
      ['pom.xml', 'high', 'Maven 测试被跳过'],
      ['service-b/pom.xml', 'high', 'Maven 测试被跳过'],
      ['src/main/resources/UserMapper.xml', 'high', 'MyBatis ${} 注入风险'],
      ['db/migrations/002_drop.sql', 'high', '高危破坏性 DDL'],
      ['.github/workflows/release.yml', 'medium', 'CI 失败阻断被跳过'],
    ]);
    expect(rule9Hits.find((f) => f.filePath === 'logs/events.jsonl')?.line).toBe(2);
    expect(rule9Hits.find((f) => f.filePath === 'config/service.yaml')?.line).toBe(2);
    expect(rule9Hits.some((f) => f.filePath === 'src/main/resources/SafeMapper.xml')).toBe(false);
    expect(rule9Hits.some((f) => f.filePath === 'db/migrations/001_comment.sql')).toBe(false);
  });

  it('reconcileWaveWithSilentRisk 对 verdict === read_only 的普通 JSON 仍挂载高危语法损坏与密钥告警，且合法时零误报', () => {
    const baseReadOnlyWave = makeWave({
      id: 'wave-readonly-json',
      isRunning: false,
      health: 'healthy',
      evidenceLevel: 'static_only',
      codeChanges: [makeFileChange('flow_save_input.json')],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '改 1 非代码文件（无需编译验证）',
        mutatedSourceFiles: 0,
        mutatedNonCodeFiles: 1,
        verificationScope: 'none',
      },
    });

    // 1. 合法 JSON：不报 unverified_source_mutation，不产生 silentRisk
    const validReconciled = reconcileWaveWithSilentRisk(baseReadOnlyWave, {
      waveId: 'wave-readonly-json',
      fileDiffs: [
        {
          filePath: 'flow_save_input.json',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-{"ok":false}\n+{"ok":true}\n',
          afterContent: '{"ok":true}\n',
        },
      ],
    });
    expect(validReconciled.silentRisk).toBeUndefined();
    expect(validReconciled.deliveryReceipt?.verdict).toBe('read_only');

    // 2. 损坏 JSON：即使 verdict === 'read_only' 也正常挂载 silentRisk 并追加高危摘要
    const brokenReconciled = reconcileWaveWithSilentRisk(baseReadOnlyWave, {
      waveId: 'wave-readonly-json',
      fileDiffs: [
        {
          filePath: 'flow_save_input.json',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-{"ok":false}\n+{"ok":\n',
          afterContent: '{"ok":\n',
        },
      ],
    });
    expect(brokenReconciled.deliveryReceipt?.verdict).toBe('read_only');
    expect(brokenReconciled.silentRisk?.highCount).toBe(1);
    expect(brokenReconciled.silentRisk?.findings[0]).toMatchObject({
      code: 'config_syntax_or_downgrade',
      severity: 'high',
      filePath: 'flow_save_input.json',
      label: 'JSON 语法损坏',
    });
    expect(brokenReconciled.deliveryReceipt?.summary).toContain('含 1 处高风险隐患待复核');
  });
});
