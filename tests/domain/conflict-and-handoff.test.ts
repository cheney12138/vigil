import { describe, expect, it } from 'vitest';
import {
  buildFileConflictGuardrail,
  buildWaveHandoffSummary,
  detectFileConflicts,
} from '../../src/domain/conflict-and-handoff.js';
import type { WaveWorkerSummary, WorkWave } from '../../src/domain/types.js';

const TS = 1_760_000_000_000;

function makeWorker(overrides: Partial<WaveWorkerSummary> = {}): WaveWorkerSummary {
  return {
    sessionId: 'w-1',
    agentType: 'pi',
    roleTitle: '子任务',
    promptSnippet: '实现模块',
    liveState: 'idle',
    isRunning: false,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    startedAt: TS,
    endedAt: TS + 30_000,
    actionCount: 4,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    microSteps: [],
    touchedFiles: ['src/a.ts'],
    inspectedFiles: [],
    ...overrides,
  };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave:test:1',
    mode: 'single_turn',
    title: '抽屉视图重构',
    summary: '完成抽屉视图重构与测试验证',
    userPrompt: '重构抽屉视图并补齐单测',
    agentTypes: ['pi'],
    startedAt: TS,
    endedAt: TS + 75_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 8,
    mutationCount: 3,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['macos/Sources/ExpandedDrawerView.swift'],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'verifying',
    microSteps: [],
    workers: [makeWorker()],
    ...overrides,
  };
}

describe('detectFileConflicts & buildFileConflictGuardrail', () => {
  it('2 个并发运行中的 worker 修改同一源码文件时精准检出 file_conflict 与红色护栏', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'w-1',
          label: '后端 API',
          isRunning: true,
          mutatedFiles: ['/Users/dev/proj/src/server.ts', 'src/only-w1.ts'],
        },
        {
          sessionId: 'w-2',
          label: '类型重构',
          isRunning: true,
          mutatedFiles: ['./src/server.ts', 'macos/Sources/DrawerHeaderView.swift'],
        },
      ],
      '/Users/dev/proj',
    );

    expect(conflicts).toEqual([
      {
        filePath: 'src/server.ts',
        fileName: 'server.ts',
        sessionIds: ['w-1', 'w-2'],
        agentLabels: ['后端 API', '类型重构'],
      },
    ]);

    const guardrail = buildFileConflictGuardrail(conflicts);
    expect(guardrail).toBeDefined();
    expect(guardrail).toMatchObject({
      code: 'file_conflict',
      severity: 'red',
      proactiveBanner: true,
      reason: '文件撞车：server.ts 被 2 个并发任务同时修改',
    });
    expect(guardrail!.steeringPrompt).toContain('server.ts');
    expect(guardrail!.steeringPrompt).toContain('后端 API、类型重构');
    expect(guardrail!.steeringPrompt).toContain('git diff');
  });

  it('多个源码文件同时撞车时按碰撞任务数降序、文件名升序排序并封顶 8 个', () => {
    const files = Array.from({ length: 10 }, (_, idx) => `src/file-${String(idx).padStart(2, '0')}.ts`);
    const conflicts = detectFileConflicts([
      {
        sessionId: 's-1',
        label: '任务 A',
        isRunning: true,
        mutatedFiles: files,
      },
      {
        sessionId: 's-2',
        label: '任务 B',
        isRunning: true,
        mutatedFiles: files,
      },
      {
        sessionId: 's-3',
        label: '任务 C',
        isRunning: true,
        mutatedFiles: ['src/hot-core.swift'],
      },
      {
        sessionId: 's-1',
        label: '任务 A',
        isRunning: true,
        mutatedFiles: ['src/hot-core.swift'],
      },
      {
        sessionId: 's-2',
        label: '任务 B',
        isRunning: true,
        mutatedFiles: ['src/hot-core.swift'],
      },
    ]);

    expect(conflicts).toHaveLength(8);
    expect(conflicts[0]).toEqual({
      filePath: 'src/hot-core.swift',
      fileName: 'hot-core.swift',
      sessionIds: ['s-1', 's-2', 's-3'],
      agentLabels: ['任务 A', '任务 B', '任务 C'],
    });
    expect(conflicts[1]?.fileName).toBe('file-00.ts');

    const guardrail = buildFileConflictGuardrail(conflicts);
    expect(guardrail?.reason).toBe('文件撞车：hot-core.swift 等 8 个文件被并发同时修改');
    expect(guardrail?.steeringPrompt).toContain('等 8 个文件');
  });

  it('仅触碰 README.md / AGENTS.md / /tmp / .gemini / lockfile 等豁免路径时不误报冲突', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'w-1',
          label: '文档任务',
          isRunning: true,
          mutatedFiles: [
            'README.md',
            'AGENTS.md',
            '/tmp/foo.ts',
            '/Users/dev/proj/.gemini/scratch.ts',
            'package-lock.json',
          ],
        },
        {
          sessionId: 'w-2',
          label: '整理任务',
          isRunning: true,
          mutatedFiles: [
            'README.md',
            'AGENTS.md',
            '/tmp/foo.ts',
            '/Users/dev/proj/.gemini/scratch.ts',
            'package-lock.json',
          ],
        },
      ],
      '/Users/dev/proj',
    );

    expect(conflicts).toEqual([]);
    expect(buildFileConflictGuardrail(conflicts)).toBeUndefined();
  });

  it('全部碰撞会话都已结束（isRunning: false）时不触发实时冲突', () => {
    const conflicts = detectFileConflicts([
      {
        sessionId: 'old-1',
        label: '历史任务 1',
        isRunning: false,
        mutatedFiles: ['src/work-wave.ts'],
      },
      {
        sessionId: 'old-2',
        label: '历史任务 2',
        isRunning: false,
        mutatedFiles: ['src/work-wave.ts'],
      },
    ]);

    expect(conflicts).toEqual([]);
  });

  it('2 个运行中 worker 各自修改不同文件时零冲突', () => {
    const conflicts = detectFileConflicts([
      {
        sessionId: 'w-1',
        label: 'UI 层',
        isRunning: true,
        mutatedFiles: ['macos/Sources/DrawerView.swift'],
      },
      {
        sessionId: 'w-2',
        label: '领域层',
        isRunning: true,
        mutatedFiles: ['src/domain/work-wave.ts'],
      },
    ]);

    expect(conflicts).toEqual([]);
  });

  it('已结束会话（isRunning: false）不混入正在碰撞的 sessionIds 与 agentLabels', () => {
    const conflicts = detectFileConflicts([
      {
        sessionId: 'run-1',
        label: '并发任务 1',
        isRunning: true,
        mutatedFiles: ['src/core.ts'],
        fileLastMutatedAt: { 'src/core.ts': TS + 10_000 },
      },
      {
        sessionId: 'run-2',
        label: '并发任务 2',
        isRunning: true,
        mutatedFiles: ['src/core.ts'],
        fileLastMutatedAt: { 'src/core.ts': TS + 15_000 },
      },
      {
        sessionId: 'done-3',
        label: '已结束任务',
        isRunning: false,
        mutatedFiles: ['src/core.ts'],
        fileLastMutatedAt: { 'src/core.ts': TS + 12_000 },
      },
    ]);

    expect(conflicts).toEqual([
      {
        filePath: 'src/core.ts',
        fileName: 'core.ts',
        sessionIds: ['run-1', 'run-2'],
        agentLabels: ['并发任务 1', '并发任务 2'],
      },
    ]);
  });

  it('父会话在派发子任务前修改同一文件（tParent < child.startedAt）属于顺序委派，不误报冲突', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'parent-1',
          label: 'Antigravity 主控',
          isRunning: true,
          startedAt: TS,
          mutatedFiles: ['Sources/Pin/PinContentView.swift'],
          fileLastMutatedAt: { 'Sources/Pin/PinContentView.swift': TS + 60_000 },
        },
        {
          sessionId: 'child-1',
          parentSessionId: 'parent-1',
          label: 'Antigravity 子任务 · Snapcut Phase 4',
          isRunning: true,
          startedAt: TS + 120_000,
          mutatedFiles: ['Sources/Pin/PinContentView.swift'],
          fileLastMutatedAt: { 'Sources/Pin/PinContentView.swift': TS + 150_000 },
        },
      ],
      '/work/snapcut',
    );

    expect(conflicts).toEqual([]);
  });

  it('父会话在子任务启动后再次修改同一文件（tParent >= child.startedAt）仍精准报警', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'parent-1',
          label: 'Antigravity 主控',
          isRunning: true,
          startedAt: TS,
          mutatedFiles: ['Sources/Pin/PinContentView.swift'],
          fileLastMutatedAt: { 'Sources/Pin/PinContentView.swift': TS + 140_000 },
        },
        {
          sessionId: 'child-1',
          parentSessionId: 'parent-1',
          label: 'Antigravity 子任务 · Snapcut Phase 4',
          isRunning: true,
          startedAt: TS + 120_000,
          mutatedFiles: ['Sources/Pin/PinContentView.swift'],
          fileLastMutatedAt: { 'Sources/Pin/PinContentView.swift': TS + 150_000 },
        },
      ],
      '/work/snapcut',
    );

    expect(conflicts).toEqual([
      {
        filePath: 'Sources/Pin/PinContentView.swift',
        fileName: 'PinContentView.swift',
        sessionIds: ['parent-1', 'child-1'],
        agentLabels: ['Antigravity 主控', 'Antigravity 子任务 · Snapcut Phase 4'],
      },
    ]);
  });

  it('兄弟子任务并发修改同一文件时精准报警，且不牵连此前改过该文件的无辜父会话', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'parent-1',
          label: 'Antigravity 主控',
          isRunning: true,
          startedAt: TS,
          mutatedFiles: ['src/shared.ts'],
          fileLastMutatedAt: { 'src/shared.ts': TS + 10_000 },
        },
        {
          sessionId: 'child-1',
          parentSessionId: 'parent-1',
          label: 'Antigravity 子任务 · 模块 A',
          isRunning: true,
          startedAt: TS + 60_000,
          mutatedFiles: ['src/shared.ts'],
          fileLastMutatedAt: { 'src/shared.ts': TS + 90_000 },
        },
        {
          sessionId: 'child-2',
          parentSessionId: 'parent-1',
          label: 'Antigravity 子任务 · 模块 B',
          isRunning: true,
          startedAt: TS + 65_000,
          mutatedFiles: ['src/shared.ts'],
          fileLastMutatedAt: { 'src/shared.ts': TS + 110_000 },
        },
      ],
      '/work/repo',
    );

    expect(conflicts).toEqual([
      {
        filePath: 'src/shared.ts',
        fileName: 'shared.ts',
        sessionIds: ['child-1', 'child-2'],
        agentLabels: ['Antigravity 子任务 · 模块 A', 'Antigravity 子任务 · 模块 B'],
      },
    ]);
  });

  it('两个长独立会话先后修改同一文件间隔 38 分钟（> 5 分钟）时不误报冲突', () => {
    const conflicts = detectFileConflicts([
      {
        sessionId: 'ind-1',
        label: '会话 A',
        isRunning: true,
        startedAt: TS,
        mutatedFiles: ['src/long.ts'],
        fileLastMutatedAt: { 'src/long.ts': TS + 60_000 },
      },
      {
        sessionId: 'ind-2',
        label: '会话 B',
        isRunning: true,
        startedAt: TS + 38 * 60 * 1000,
        mutatedFiles: ['src/long.ts'],
        fileLastMutatedAt: { 'src/long.ts': TS + 39 * 60 * 1000 },
      },
    ]);

    expect(conflicts).toEqual([]);
  });

  it('位于不同 worktree cwd 的两个会话修改同名相对路径 src/foo.ts 时不误报冲突', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'wt-1',
          label: 'Worktree 1',
          isRunning: true,
          cwd: '/repo-wt-1',
          mutatedFiles: ['src/foo.ts'],
        },
        {
          sessionId: 'wt-2',
          label: 'Worktree 2',
          isRunning: true,
          cwd: '/repo-wt-2',
          mutatedFiles: ['./src/foo.ts'],
        },
      ],
      '/repo',
    );

    expect(conflicts).toEqual([]);
  });

  it('父目录与子目录会话分别以绝对路径与相对路径修改同一物理文件时精准对齐并检出冲突', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'root-sess',
          label: '根工作区会话',
          isRunning: true,
          cwd: '/work/root',
          mutatedFiles: ['/work/root/sub/PinContentView.swift'],
          fileLastMutatedAt: { '/work/root/sub/PinContentView.swift': TS + 10_000 },
        },
        {
          sessionId: 'sub-sess',
          label: '子目录会话',
          isRunning: true,
          cwd: '/work/root/sub',
          mutatedFiles: ['./PinContentView.swift'],
          fileLastMutatedAt: { './PinContentView.swift': TS + 20_000 },
        },
      ],
      '/work/root',
    );

    expect(conflicts).toEqual([
      {
        filePath: 'sub/PinContentView.swift',
        fileName: 'PinContentView.swift',
        sessionIds: ['root-sess', 'sub-sess'],
        agentLabels: ['根工作区会话', '子目录会话'],
      },
    ]);
  });

  it('并发写入同一 .json / .yml 数据或配置文件时仍触发 file_conflict，不豁免数据撞车', () => {
    const conflicts = detectFileConflicts(
      [
        {
          sessionId: 'w-1',
          label: 'Worker A',
          isRunning: true,
          mutatedFiles: ['flow_save_input.json', 'config/application.yml', 'README.md'],
        },
        {
          sessionId: 'w-2',
          label: 'Worker B',
          isRunning: true,
          mutatedFiles: ['./flow_save_input.json', 'config/application.yml', 'package-lock.json'],
        },
      ],
      '/work/repo',
    );

    expect(conflicts).toEqual([
      {
        filePath: 'config/application.yml',
        fileName: 'application.yml',
        sessionIds: ['w-1', 'w-2'],
        agentLabels: ['Worker A', 'Worker B'],
      },
      {
        filePath: 'flow_save_input.json',
        fileName: 'flow_save_input.json',
        sessionIds: ['w-1', 'w-2'],
        agentLabels: ['Worker A', 'Worker B'],
      },
    ]);
    const guardrail = buildFileConflictGuardrail(conflicts);
    expect(guardrail?.code).toBe('file_conflict');
    expect(guardrail?.severity).toBe('red');
  });
});

describe('buildWaveHandoffSummary', () => {
  it('运行中的波次不生成交接摘要（返回 undefined）', () => {
    const wave = makeWave({
      isRunning: true,
      endedAt: undefined,
      codeChanges: [
        {
          path: 'src/a.ts',
          addedLines: 10,
          removedLines: 2,
          symbols: ['run'],
          editCount: 1,
        },
      ],
    });
    expect(buildWaveHandoffSummary(wave)).toBeUndefined();
  });

  it('已结束的纯只读波次（0 代码改动）不生成交接摘要', () => {
    const wave = makeWave({
      isRunning: false,
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
      },
    });
    expect(buildWaveHandoffSummary(wave)).toBeUndefined();
  });

  it('已实测通过的并行波次生成结构化 0-Token Markdown 摘要（无 +0/-0 噪音）', () => {
    const wave = makeWave({
      mode: 'parallel_wave',
      title: '灵动岛视觉与高度自适应',
      startedAt: TS,
      endedAt: TS + 95_000,
      isRunning: false,
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 3 文件 · Swift 测试 45/45 通过',
        mutatedSourceFiles: 3,
      },
      codeChanges: [
        {
          path: 'macos/Sources/ExpandedDrawerView.swift',
          addedLines: 120,
          removedLines: 45,
          symbols: ['ExpandedDrawerView', 'reportDesiredHeight'],
          editCount: 3,
        },
        {
          path: 'macos/Sources/DrawerHeaderView.swift',
          addedLines: 412,
          removedLines: 0,
          symbols: [],
          editCount: 1,
        },
        {
          path: 'macos/Sources/NotchPanel.swift',
          addedLines: 0,
          removedLines: 0,
          symbols: ['updateLayout'],
          editCount: 1,
        },
      ],
      workers: [
        makeWorker({
          sessionId: 'orch-1',
          role: 'orchestrator',
          roleTitle: 'Antigravity 主控',
          touchedFiles: [],
        }),
        makeWorker({
          sessionId: 'child-1',
          role: 'worker',
          stageTitle: '抽屉布局视图',
          touchedFiles: [
            'macos/Sources/ExpandedDrawerView.swift',
            'macos/Sources/DrawerHeaderView.swift',
          ],
        }),
        makeWorker({
          sessionId: 'child-2',
          role: 'worker',
          stageTitle: '灵动岛面板适配',
          touchedFiles: ['macos/Sources/NotchPanel.swift'],
        }),
      ],
    });

    const markdown = buildWaveHandoffSummary(wave);
    expect(markdown).toBeDefined();
    expect(markdown).toContain('### 交付摘要：灵动岛视觉与高度自适应');
    expect(markdown).toContain(
      '- **验收状态**：✅ 已实测通过（改 3 文件 · Swift 测试 45/45 通过） · 耗时 1m 35s',
    );
    expect(markdown).toContain('- **改动文件（3 个，+532/-45）**：');
    expect(markdown).toContain(
      '  - `ExpandedDrawerView.swift` (+120/-45) · `ExpandedDrawerView`, `reportDesiredHeight`',
    );
    expect(markdown).toContain('  - `DrawerHeaderView.swift` (+412)');
    expect(markdown).toContain('  - `NotchPanel.swift` · `updateLayout`');
    expect(markdown).not.toContain('+0/-0');
    expect(markdown).not.toContain('-0)');
    expect(markdown).toContain('- **并行子任务（2 个）**：');
    expect(markdown).toContain('  - 抽屉布局视图（改 2 个文件）');
    expect(markdown).toContain('  - 灵动岛面板适配（改 1 个文件）');
    expect(markdown).not.toContain('Antigravity 主控');
  });

  it('超过 10 个改动文件时截断并追加「…其余 M 个文件」，并按 verdict 渲染未验证 / 失败状态', () => {
    const manyChanges = Array.from({ length: 12 }, (_, idx) => ({
      path: `src/module-${idx + 1}.ts`,
      addedLines: 5,
      removedLines: 1,
      symbols: [],
      editCount: 1,
    }));
    const unverified = makeWave({
      title: '',
      userPrompt: '这是一个非常长的任务标题用于验证超过六十个字符时是否会被干净截断到合适长度并且带省略号结尾',
      deliveryReceipt: {
        verdict: 'unverified_mutation',
        summary: '改 12 文件 · 末次改动后未跑编译/测试',
        mutatedSourceFiles: 12,
      },
      codeChanges: manyChanges,
    });

    const unverifiedMd = buildWaveHandoffSummary(unverified)!;
    expect(unverifiedMd).toContain('⚠️ 改动后未跑测试');
    expect(unverifiedMd).toContain('…');
    expect(unverifiedMd).toContain('  - …其余 2 个文件');

    const failing = makeWave({
      deliveryReceipt: {
        verdict: 'failing_exit',
        summary: '改 1 文件 · 末次校验仍失败',
        mutatedSourceFiles: 1,
      },
      codeChanges: [manyChanges[0]!],
    });
    expect(buildWaveHandoffSummary(failing)).toContain('❌ 结束（测试未通过）');
  });

  it('包含来源会话（Agent + Session ID）、会话路径与原项目目录，且正确过滤占位 ID 与 <memory>', () => {
    const traceableWave = makeWave({
      mode: 'parallel_wave',
      orchestratorAgentType: 'antigravity',
      agentTypes: ['antigravity', 'claude-code'],
      primarySessionId: 'conv-agy-123',
      primarySourcePath: '/Users/dev/.gemini/antigravity/brain/conv-agy-123/transcript.jsonl',
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 1 文件 · vitest 通过',
        mutatedSourceFiles: 1,
      },
      codeChanges: [
        {
          path: 'src/domain/work-wave.ts',
          addedLines: 12,
          removedLines: 3,
          symbols: ['buildSingleTurnWave'],
          editCount: 1,
        },
      ],
    });

    const traceableMd = buildWaveHandoffSummary(traceableWave, {
      workspaceCwd: '/Users/dev/agentBuild',
    })!;
    expect(traceableMd).toContain('- **来源会话**：Antigravity · Session ID `conv-agy-123`');
    expect(traceableMd).toContain(
      '- **会话路径**：`/Users/dev/.gemini/antigravity/brain/conv-agy-123/transcript.jsonl`',
    );
    expect(traceableMd).toContain('- **原项目目录**：`/Users/dev/agentBuild`');
    expect(traceableMd).not.toContain('Antigravity 主控');

    const statusIdx = traceableMd.indexOf('- **验收状态**：');
    const sourceIdx = traceableMd.indexOf('- **来源会话**：');
    const pathIdx = traceableMd.indexOf('- **会话路径**：');
    const cwdIdx = traceableMd.indexOf('- **原项目目录**：');
    const filesIdx = traceableMd.indexOf('- **改动文件');
    expect(statusIdx).toBeGreaterThan(-1);
    expect(sourceIdx).toBeGreaterThan(statusIdx);
    expect(pathIdx).toBeGreaterThan(sourceIdx);
    expect(cwdIdx).toBeGreaterThan(pathIdx);
    expect(filesIdx).toBeGreaterThan(cwdIdx);

    const placeholderAndMemory = makeWave({
      agentTypes: ['claude-code'],
      primarySessionId: 'unknown-claude-session',
      primarySourcePath: '<memory>',
      workers: [
        makeWorker({
          sessionId: 'unknown-claude-session',
          agentType: 'claude-code',
          sourcePath: '<memory>',
        }),
      ],
      codeChanges: [
        {
          path: 'src/a.ts',
          addedLines: 4,
          removedLines: 1,
          symbols: [],
          editCount: 1,
        },
      ],
    });

    const filteredMd = buildWaveHandoffSummary(placeholderAndMemory)!;
    expect(filteredMd).not.toContain('来源会话');
    expect(filteredMd).not.toContain('unknown-claude-session');
    expect(filteredMd).not.toContain('会话路径');
    expect(filteredMd).not.toContain('<memory>');
    expect(filteredMd).not.toContain('原项目目录');

    const fallbackAgentWithPath = makeWave({
      agentTypes: ['codex'],
      primarySessionId: 'unknown-codex-session',
      primarySourcePath: undefined,
      workers: [
        makeWorker({
          sessionId: 'unknown-codex-session',
          agentType: 'codex',
          sourcePath: '/Users/dev/.codex/sessions/rollout-1.jsonl',
        }),
      ],
      codeChanges: [
        {
          path: 'src/a.ts',
          addedLines: 4,
          removedLines: 1,
          symbols: [],
          editCount: 1,
        },
      ],
    });
    const fallbackMd = buildWaveHandoffSummary(fallbackAgentWithPath)!;
    expect(fallbackMd).toContain('- **来源会话**：Codex\n');
    expect(fallbackMd).not.toContain('Session ID');
    expect(fallbackMd).toContain('- **会话路径**：`/Users/dev/.codex/sessions/rollout-1.jsonl`');
  });

  it('仅数据/文档改动的 read_only 波次渲染 📄 仅数据/文档改动（无需编译验证），绝不印出未跑测试警告', () => {
    const dataOnlyWave = makeWave({
      evidenceLevel: 'static_only',
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '改 1 数据/文档 · 无需编译验证',
        mutatedSourceFiles: 0,
        mutatedNonCodeFiles: 1,
        verificationScope: 'none',
      },
      codeChanges: [
        {
          path: 'flow_save_input.json',
          addedLines: 20,
          removedLines: 0,
          symbols: [],
          editCount: 1,
          fileCategory: 'data_or_doc',
        },
      ],
      touchedFiles: ['flow_save_input.json'],
    });

    const md = buildWaveHandoffSummary(dataOnlyWave)!;
    expect(md).toContain('📄 仅数据/文档改动（无需编译验证）');
    expect(md).toContain('`flow_save_input.json` (+20)');
    expect(md).not.toContain('⚠️ 改动后未跑测试');
  });
});
