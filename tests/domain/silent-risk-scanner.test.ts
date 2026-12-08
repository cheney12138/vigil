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
      'macos/Sources/Service.swift',
      'pkg/server.go',
      'crates/lib.rs',
      'py/handler.py',
      'jvm/Client.java',
    ]);
    expect(contractFiles).not.toContain('src/additive.ts');
    expect(contractFiles).not.toContain('src/comments-only.ts');
    expect(report!.findings[0]).toMatchObject({
      code: 'public_contract_change',
      severity: 'high',
      filePath: 'src/api.ts',
      line: 5,
      label: '改公共签名',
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
      filePath: 'tests/domain/a.test.ts',
      line: 14,
      label: '删减断言',
      detail: '测试断言净减少 1 处',
    });
    expect(report!.findings[1]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      filePath: 'tests/domain/b.spec.ts',
      line: 5,
      label: '跳过测试',
      detail: '新增跳过测试标记',
    });
    expect(report!.findings[2]).toMatchObject({
      code: 'test_assertion_weakened',
      severity: 'high',
      filePath: 'macos/Tests/PulseTests.swift',
      line: 20,
      label: '删减断言',
      detail: '测试断言净减少 2 处',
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
        label: '动配置/门禁',
        detail: '修改了项目配置、构建或门禁边界文件',
      },
      {
        code: 'unverified_source_mutation',
        severity: 'medium',
        filePath: 'macos/Sources/View.swift',
        label: '无验证背书',
        detail: '本轮修改后缺少匹配的编译或测试通过记录',
      },
    ]);
    expect(report!.summary).toBe('含 1 处静默风险待复核 · 1 个文件待验证');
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
    expect(report!.summary).toBe('含 4 处高危静默风险（共 5 处待复核） · 4 个文件待验证');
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
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export const VERSION = 1;\n+export const VERSION = 2;\n',
        },
      ],
    };

    const reconciled = reconcileWaveWithSilentRisk(wave, input);
    expect(reconciled.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(reconciled.deliveryReceipt?.summary).toBe(
      '改 2 文件 · vitest 全部通过 · 含 1 处高危静默风险（共 2 处待复核）',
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
      '改 2 文件 · vitest 全部通过 · 含 1 处静默风险待复核',
    );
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
    expect(headWave.deliveryReceipt?.summary).toContain('含 1 处高危静默风险（共 2 处待复核）');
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
        label: '无验证背书',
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
    expect(reportWithoutConfig!.summary).toBe('含 1 处高危静默风险 · 12 个文件待验证');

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
          unifiedDiff: '@@ -1,1 +1,1 @@\n-export const A = 1;\n+export const A = 2;\n',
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
    expect(report!.summary).toBe('含 1 处高危静默风险 · 2 个文件待沙箱外重跑');
  });
});
