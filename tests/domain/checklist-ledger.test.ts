import { describe, expect, it } from 'vitest';

import {
  applyChecklistUpdate,
  applyChecklistWaive,
  buildChecklistCompletionAudit,
  buildChecklistStopFeedbackPrompt,
  buildWorkspaceSummaries,
  checklistTitleSimilarity,
  DEFAULT_CHECKLIST_SIMILARITY_THRESHOLD,
  evaluateShadowChecklistIncomplete,
  evaluateShadowCounterfactual,
  isChecklistLedgerSettled,
  mergeChecklistLedgers,
  projectChecklistLedgerFromFacts,
  SessionEngine,
  type FactEvent,
  type PlanUpdatedFact,
} from '../../src/domain/index.js';
import { parseClaudeSessionJsonl } from '../../src/adapters/claude-code/parser.js';

const T0 = 1_798_000_000_000;

describe('Checklist Completion Gate · pure domain High-Water Ledger', () => {
  it('empty checklist is vacuously settled and never triggers audit or trace', () => {
    expect(isChecklistLedgerSettled(undefined)).toBe(true);
    expect(buildChecklistCompletionAudit(undefined)).toBeUndefined();
    expect(
      evaluateShadowChecklistIncomplete({
        sessionId: 'sess-empty',
        agent: 'claude-code',
        ledger: undefined,
        nowMs: T0,
      }),
    ).toBeNull();
  });

  it('tracks cross-turn interruption carry-over and prevents silent checklist wipe in WorkWave', () => {
    const engine = new SessionEngine();
    const facts: FactEvent[] = [
      {
        kind: 'session_meta',
        id: 'm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-carry',
        agentType: 'antigravity',
        cwd: '/repo/demo',
      },
      {
        kind: 'user_prompt',
        id: 'u1',
        parentId: 'm1',
        ts: T0 + 100,
        text: '完成 7 步重构任务',
      },
      {
        kind: 'plan_updated',
        id: 'p1',
        parentId: 'u1',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '重构路由模块', status: 'done' },
          { title: '补齐权限中间件', status: 'done' },
          { title: '迁移数据库脚本', status: 'in_progress' },
          { title: '补充集成单测', status: 'pending' },
        ],
      },
      // User interrupts mid-task with a quick tangent -> starts Turn 2 with NO plan_updated!
      {
        kind: 'user_prompt',
        id: 'u2',
        parentId: 'p1',
        ts: T0 + 10_000,
        text: '对了顺手修一下拼写错误',
      },
      {
        kind: 'assistant_note',
        id: 'a2',
        parentId: 'u2',
        ts: T0 + 15_000,
        text: '拼写已修复完成。',
        stopReason: 'end_turn',
      },
    ];
    engine.appendAll(facts);
    const proj = engine.getProjection();
    expect(proj.checklistLedger?.items).toHaveLength(4);

    // Latest turn has no planSteps of its own, yet WorkWave restores cross-turn ledger & elevates to amber watch
    const workspaces = buildWorkspaceSummaries([
      {
        sessionId: 'sess-carry',
        agentType: 'antigravity',
        cwd: '/repo/demo',
        projectName: 'demo',
        liveState: 'idle',
        lastActivityAt: T0 + 15_000,
        headline: '拼写已修复完成',
        projection: proj,
      },
    ]);
    const latestWave = workspaces[0]?.waves[0];
    expect(latestWave?.checklistAudit?.isGateViolated).toBe(true);
    expect(latestWave?.checklistAudit?.highWaterTotal).toBe(4);
    expect(latestWave?.checklistAudit?.resolvedCount).toBe(2);
    expect(latestWave?.checklistAudit?.unresolvedCount).toBe(2);
    expect(latestWave?.planSteps?.length).toBe(4);
    expect(latestWave?.health).toBe('watch');
  });

  it('detects silently dropped items and unconfirmed skipped items, while ignoring pruned done items and minor title edits', () => {
    let ledger = applyChecklistUpdate({
      steps: [
        { title: '1. 修复登录 bug', status: 'done' },
        { title: '2. 实现网关参数校验', status: 'in_progress' },
        { title: '3. 更新迁移脚本', status: 'pending' },
        { title: '4. 补齐文档说明', status: 'pending' },
      ],
      turnIndex: 1,
      nowMs: T0 + 1000,
      sourceTool: 'update_steps',
      factId: 'f1',
    });

    // Update 2:
    // - Step 1 (already done) is pruned -> MUST NOT be flagged as dropped!
    // - Step 2 title is slightly reworded and marked done -> MUST match via similarity, zero FP!
    // - Step 3 is silently omitted -> MUST be marked `dropped` ('removed_in_update')!
    // - Step 4 is self-marked `skipped` without user confirmation -> MUST remain unresolved!
    ledger = applyChecklistUpdate({
      prev: ledger,
      steps: [
        { title: '实现网关参数校验与单测', status: 'done' },
        { title: '补齐文档说明', status: 'skipped' },
      ],
      turnIndex: 1,
      nowMs: T0 + 5000,
      sourceTool: 'update_steps',
      factId: 'f2',
    });

    const audit = buildChecklistCompletionAudit(ledger);
    expect(audit).toBeDefined();
    expect(audit!.highWaterTotal).toBe(4);
    expect(audit!.resolvedCount).toBe(2);
    expect(audit!.droppedCount).toBe(1);
    expect(audit!.unconfirmedSkippedCount).toBe(1);
    expect(audit!.unresolvedCount).toBe(2);
    expect(audit!.isGateViolated).toBe(true);
    expect(audit!.summary).toBe('还有 2 项计划未完成（2/4 · 1 项已删去、1 项已跳过）');
    expect(audit!.summary).not.toContain('结案');
    expect(audit!.followUpPrompt).not.toContain('结案');
    const stopPrompt = buildChecklistStopFeedbackPrompt(audit!);
    expect(stopPrompt).toContain('[Vigil 清单完备性闸门 · shadow_checklist_incomplete]');
    expect(stopPrompt).toContain('已删去');
    expect(stopPrompt).toContain('已跳过');
    expect(stopPrompt).not.toContain('结案');
    expect(stopPrompt).not.toContain('豁免');

    const droppedItem = audit!.items.find((i) => i.rawStatus === 'dropped');
    expect(droppedItem?.title).toContain('更新迁移脚本');
    expect(droppedItem?.droppedReason).toBe('removed_in_update');

    // User waives the remaining 2 items -> settled cleanly & starts fresh cycle on next plan
    const waived = applyChecklistWaive(ledger, { waiveAll: true, nowMs: T0 + 8000, note: '已确认无需做' });
    expect(isChecklistLedgerSettled(waived)).toBe(true);
    const waivedAudit = buildChecklistCompletionAudit(waived);
    expect(waivedAudit?.isGateViolated).toBe(false);
    expect(waivedAudit?.waivedCount).toBe(2);
    expect(waivedAudit?.resolvedCount).toBe(4);
    expect(waivedAudit?.summary).toBe('清单已完成 4/4（含 2 项已忽略）');
    expect(waivedAudit?.summary).not.toContain('结案');
    expect(waivedAudit?.summary).not.toContain('豁免');

    // Fresh cycle starts cleanly after previous ledger settled
    const nextCycle = applyChecklistUpdate({
      prev: waived,
      steps: [{ title: '全新任务 A', status: 'in_progress' }],
      turnIndex: 2,
      nowMs: T0 + 20_000,
      sourceTool: 'update_steps',
      factId: 'f3',
    });
    expect(nextCycle.ledgerId).not.toBe(waived.ledgerId);
    expect(nextCycle.items).toHaveLength(1);
    expect(nextCycle.items[0]?.title).toBe('全新任务 A');
  });

  it('tracks Claude Code TaskUpdate(status="deleted") as dropped task_deleted via stable host taskId', () => {
    const jsonl = [
      JSON.stringify({
        type: 'user',
        timestamp: new Date(T0).toISOString(),
        cwd: '/repo/claude-demo',
        message: { role: 'user', content: '执行两步任务' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(T0 + 1000).toISOString(),
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c1', name: 'TaskCreate', input: { subject: '修改 API 处理器' } },
            { type: 'tool_use', id: 'c2', name: 'TaskCreate', input: { subject: '补齐边界单测' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(T0 + 3000).toISOString(),
        message: {
          id: 'msg-2',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c3', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
            { type: 'tool_use', id: 'c4', name: 'TaskUpdate', input: { taskId: '2', status: 'deleted' } },
          ],
        },
      }),
    ].join('\n');

    const parsed = parseClaudeSessionJsonl(jsonl, '/tmp/claude-del-test.jsonl');
    const plans = parsed.events.filter((e): e is PlanUpdatedFact => e.kind === 'plan_updated');
    expect(plans.at(-1)?.deletedStepIds).toEqual(['2']);

    const { ledger } = projectChecklistLedgerFromFacts(parsed.events);
    const audit = buildChecklistCompletionAudit(ledger);
    expect(audit?.highWaterTotal).toBe(2);
    expect(audit?.resolvedCount).toBe(1);
    expect(audit?.droppedCount).toBe(1);
    const deleted = audit?.items.find((item) => item.itemId === 'task:2');
    expect(deleted?.rawStatus).toBe('dropped');
    expect(deleted?.droppedReason).toBe('task_deleted');
  });

  it('starts a fresh ledger cycle when a new user prompt introduces a disjoint >=2-step plan', () => {
    const first = applyChecklistUpdate({
      steps: [
        { title: '改造登录接口', status: 'done' },
        { title: '补写登录单测', status: 'pending' },
      ],
      turnIndex: 1,
      nowMs: T0 + 1000,
    });
    const firstWithBlockCount = { ...first, autoBlockCount: 1 };
    const replaced = applyChecklistUpdate({
      prev: firstWithBlockCount,
      steps: [
        { title: '排查缓存穿透告警', status: 'done' },
        { title: '修复 Redis 连接池超时', status: 'pending' },
      ],
      turnIndex: 2,
      nowMs: T0 + 5000,
      isAfterNewUserPrompt: true,
    });
    expect(replaced.ledgerId).not.toBe(first.ledgerId);
    expect(replaced.autoBlockCount).toBe(0);
    expect(replaced.items).toHaveLength(2);
    expect(replaced.items.map((i) => i.title)).toEqual([
      '排查缓存穿透告警',
      '修复 Redis 连接池超时',
    ]);
    const audit = buildChecklistCompletionAudit(replaced);
    expect(audit?.highWaterTotal).toBe(2);
    expect(audit?.resolvedCount).toBe(1);
    expect(audit?.droppedCount).toBe(0);
    expect(audit?.summary).toBe('还有 1 项计划未完成（1/2 · 1 项未完成）');

    // Single-step update after new prompt MUST still preserve old unresolved items
    const singleStepUpdate = applyChecklistUpdate({
      prev: first,
      steps: [{ title: '完全不相关的单步任务', status: 'done' }],
      turnIndex: 2,
      nowMs: T0 + 6000,
      isAfterNewUserPrompt: true,
    });
    expect(singleStepUpdate.ledgerId).toBe(first.ledgerId);
    expect(singleStepUpdate.items.find((i) => i.title === '补写登录单测')?.droppedReason).toBe(
      'removed_in_update',
    );

    // Same-turn disjoint update (isAfterNewUserPrompt: false) MUST still flag dropped items
    const sameTurnReplace = applyChecklistUpdate({
      prev: first,
      steps: [
        { title: '排查缓存穿透告警', status: 'done' },
        { title: '修复 Redis 连接池超时', status: 'done' },
      ],
      turnIndex: 1,
      nowMs: T0 + 6000,
      isAfterNewUserPrompt: false,
    });
    expect(sameTurnReplace.ledgerId).toBe(first.ledgerId);
    expect(sameTurnReplace.items.find((i) => i.title === '补写登录单测')?.droppedReason).toBe(
      'removed_in_update',
    );

    // Explicit deletedStepIds after new prompt MUST still track task_deleted
    const withTaskIds = applyChecklistUpdate({
      steps: [
        { id: '1', title: '改造登录接口', status: 'done' },
        { id: '2', title: '补写登录单测', status: 'pending' },
      ],
      turnIndex: 1,
      nowMs: T0 + 1000,
    });
    const deletedAfterPrompt = applyChecklistUpdate({
      prev: withTaskIds,
      steps: [
        { title: '新任务 A', status: 'done' },
        { title: '新任务 B', status: 'done' },
      ],
      deletedStepIds: ['2'],
      turnIndex: 2,
      nowMs: T0 + 6000,
      isAfterNewUserPrompt: true,
    });
    expect(deletedAfterPrompt.ledgerId).toBe(withTaskIds.ledgerId);
    expect(deletedAfterPrompt.items.find((i) => i.itemId === 'task:2')?.droppedReason).toBe(
      'task_deleted',
    );
  });

  it('pairs Chinese qualifier-inserted rewordings without false positives on unrelated shared-prefix steps', () => {
    const similarScore = checklistTitleSimilarity(
      '排查登录态不兼容的原因',
      '排查沙箱里登录态不兼容的原因',
    );
    expect(similarScore).toBeGreaterThanOrEqual(DEFAULT_CHECKLIST_SIMILARITY_THRESHOLD);

    const unrelatedScore = checklistTitleSimilarity(
      '确认快照写入成功',
      '确认日报能读到新快照',
    );
    expect(unrelatedScore).toBeLessThan(DEFAULT_CHECKLIST_SIMILARITY_THRESHOLD);

    const first = applyChecklistUpdate({
      steps: [{ title: '排查登录态不兼容的原因', status: 'in_progress' }],
      turnIndex: 1,
      nowMs: T0 + 1000,
    });
    const second = applyChecklistUpdate({
      prev: first,
      steps: [{ title: '排查沙箱里登录态不兼容的原因', status: 'done' }],
      turnIndex: 1,
      nowMs: T0 + 2000,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.rawStatus).toBe('done');
    expect(second.items[0]?.droppedReason).toBeUndefined();
    expect(isChecklistLedgerSettled(second)).toBe(true);
  });

  it('sets wave health to watch for non-failed checklist violations and alert only when failedCount > 0 or already alert', () => {
    // Case 1: failed item -> alert
    const failedEngine = new SessionEngine();
    failedEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'fm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-failed-cl',
        agentType: 'pi',
        cwd: '/repo/failed-cl',
      },
      { kind: 'user_prompt', id: 'fu1', parentId: 'fm1', ts: T0 + 100, text: '执行任务' },
      {
        kind: 'plan_updated',
        id: 'fp1',
        parentId: 'fu1',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '步骤 A', status: 'done' },
          { title: '步骤 B', status: 'failed' },
        ],
      },
      {
        kind: 'assistant_note',
        id: 'fa1',
        parentId: 'fp1',
        ts: T0 + 1000,
        text: '步骤 B 失败',
        stopReason: 'end_turn',
      },
    ]);
    const failedWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-failed-cl',
        agentType: 'pi',
        cwd: '/repo/failed-cl',
        projectName: 'failed-cl',
        liveState: 'idle',
        lastActivityAt: T0 + 1000,
        headline: '步骤 B 失败',
        projection: failedEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(failedWave?.checklistAudit?.failedCount).toBe(1);
    expect(failedWave?.health).toBe('alert');

    // Case 2: already alert wave (failing exit) with only pending checklist item -> stays alert (never downgraded)
    const alertEngine = new SessionEngine();
    alertEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'am1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-already-alert',
        agentType: 'pi',
        cwd: '/repo/already-alert',
      },
      { kind: 'user_prompt', id: 'au1', parentId: 'am1', ts: T0 + 100, text: '跑测试' },
      {
        kind: 'plan_updated',
        id: 'ap1',
        parentId: 'au1',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '运行测试', status: 'pending' },
          { title: '整理结果', status: 'done' },
        ],
      },
      {
        kind: 'action_started',
        id: 'amut-s',
        parentId: 'ap1',
        ts: T0 + 250,
        callId: 'c-mut',
        tool: 'edit_file',
        category: 'mutate',
        targetPath: 'src/foo.ts',
      },
      {
        kind: 'action_finished',
        id: 'amut-e',
        parentId: 'amut-s',
        ts: T0 + 280,
        callId: 'c-mut',
        tool: 'edit_file',
        isError: false,
        durationMs: 30,
      },
      {
        kind: 'action_started',
        id: 'as1',
        parentId: 'amut-e',
        ts: T0 + 300,
        callId: 'c-fail',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        kind: 'action_finished',
        id: 'ae1',
        parentId: 'as1',
        ts: T0 + 900,
        callId: 'c-fail',
        tool: 'bash',
        isError: true,
        exitCode: 1,
        durationMs: 600,
      },
      {
        kind: 'assistant_note',
        id: 'aa1',
        parentId: 'ae1',
        ts: T0 + 1000,
        text: '测试报错',
        stopReason: 'end_turn',
      },
    ]);
    const alertWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-already-alert',
        agentType: 'pi',
        cwd: '/repo/already-alert',
        projectName: 'already-alert',
        liveState: 'idle',
        lastActivityAt: T0 + 1000,
        headline: '测试报错',
        projection: alertEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(alertWave?.deliveryReceipt?.verdict).toBe('failing_exit');
    expect(alertWave?.checklistAudit?.failedCount).toBe(0);
    expect(alertWave?.checklistAudit?.isGateViolated).toBe(true);
    expect(alertWave?.health).toBe('alert');
  });

  it('monotonically merges Hook & Daemon ledgers without ever losing user waives', () => {
    const base = applyChecklistUpdate({
      steps: [
        { title: '步骤 A', status: 'done' },
        { title: '步骤 B', status: 'pending' },
      ],
      turnIndex: 1,
      nowMs: T0 + 1000,
    });
    const daemonWaived = applyChecklistWaive(base, {
      waiveAll: true,
      nowMs: T0 + 2000,
      note: '人工豁免',
    });
    const hookState = { ...base, autoBlockCount: 1, updatedAt: T0 + 3000 };
    const merged = mergeChecklistLedgers(hookState, daemonWaived);
    expect(merged?.autoBlockCount).toBe(1);
    expect(isChecklistLedgerSettled(merged)).toBe(true);
  });

  it('does not stitch an unsettled earlier plan cycle onto a disjoint fresh plan cycle or expired ledger during merge, and self-heals polluted same-ledgerId snapshots', () => {
    const HOUR_MS = 60 * 60 * 1000;

    // Turn 86: 2 items where 1 got silently dropped -> unsettled old ledger in guard-state
    const turn86Initial = applyChecklistUpdate({
      steps: [
        { title: '设计 Metal 光学眼眸内核', status: 'done' },
        { title: '并行实现着色器引擎与设置项', status: 'in_progress' },
      ],
      turnIndex: 86,
      nowMs: T0 + 1000,
      sourceTool: 'update_steps',
    });
    const turn86Unsettled = applyChecklistUpdate({
      prev: turn86Initial,
      steps: [{ title: '设计 Metal 光学眼眸内核', status: 'done' }],
      turnIndex: 86,
      nowMs: T0 + 5000,
      sourceTool: 'update_steps',
    });
    expect(isChecklistLedgerSettled(turn86Unsettled)).toBe(false);

    // Turn 89: new user prompt introduces a disjoint >=2-step plan -> fresh ledgerId
    const turn89Fresh = applyChecklistUpdate({
      prev: turn86Unsettled,
      steps: [
        { title: '核查 FSM 与进程探活代码', status: 'done' },
        { title: '接入 macOS 标为已结束按钮', status: 'done' },
      ],
      turnIndex: 89,
      nowMs: T0 + 25 * 60 * 1000,
      sourceTool: 'update_steps',
      isAfterNewUserPrompt: true,
    });
    expect(turn89Fresh.ledgerId).not.toBe(turn86Unsettled.ledgerId);

    // Merging unsettled Turn 86 guard-state with fresh Turn 89 projection MUST keep only Turn 89
    const mergedForward = mergeChecklistLedgers(turn86Unsettled, turn89Fresh);
    const mergedReverse = mergeChecklistLedgers(turn89Fresh, turn86Unsettled);
    expect(mergedForward?.ledgerId).toBe(turn89Fresh.ledgerId);
    expect(mergedForward?.items.map((i) => i.title)).toEqual([
      '核查 FSM 与进程探活代码',
      '接入 macOS 标为已结束按钮',
    ]);
    expect(mergedReverse?.ledgerId).toBe(turn89Fresh.ledgerId);
    expect(mergedReverse?.items).toHaveLength(2);

    // Even a 1-step fresh ledger past 4h TTL MUST supersede the expired unsettled ledger
    const nextMorningSingleStep = applyChecklistUpdate({
      prev: turn86Unsettled,
      steps: [{ title: '次日新单步检查', status: 'done' }],
      turnIndex: 90,
      nowMs: T0 + 5 * HOUR_MS,
      sourceTool: 'update_steps',
      isAfterNewUserPrompt: true,
    });
    const mergedAfterTtl = mergeChecklistLedgers(turn86Unsettled, nextMorningSingleStep);
    expect(mergedAfterTtl?.ledgerId).toBe(nextMorningSingleStep.ledgerId);
    expect(mergedAfterTtl?.items).toHaveLength(1);

    // Same-ledgerId self-healing: polluted disk snapshot carrying pre-birth Turn 86 items + Turn 90 clean projection
    const turn90Clean = applyChecklistUpdate({
      steps: [
        { title: '核查悬停按钮与配色', status: 'done' },
        { title: '新增原色开心悬停神态', status: 'done' },
      ],
      turnIndex: 90,
      nowMs: T0 + 16 * HOUR_MS,
      sourceTool: 'update_steps',
    });
    const pollutedSameId = {
      ...turn90Clean,
      items: [...turn90Clean.items, ...turn86Unsettled.items],
    };
    const healed = mergeChecklistLedgers(pollutedSameId, turn90Clean);
    expect(healed?.ledgerId).toBe(turn90Clean.ledgerId);
    expect(healed?.items.map((i) => i.title)).toEqual([
      '核查悬停按钮与配色',
      '新增原色开心悬停神态',
    ]);
  });

  it('prevents cross-cycle stitching and self-heals polluted guard-state even when /compact rolls turnIndex backward below a stale dropped ledger', () => {
    const MIN_MS = 60 * 1000;

    // Earlier unsettled ledger (turnIndex 32) carrying a dropped step from 30 minutes ago
    const oldInitial = applyChecklistUpdate({
      steps: [
        { title: '并行推进护栏瘦身与架构蓝图', status: 'done' },
        { title: '重启 Daemon 实测 CPU 和内存', status: 'in_progress' },
      ],
      turnIndex: 32,
      nowMs: T0 + 1 * MIN_MS,
      sourceTool: 'update_steps',
    });
    const oldUnsettled = applyChecklistUpdate({
      prev: oldInitial,
      steps: [{ title: '并行推进护栏瘦身与架构蓝图', status: 'done' }],
      turnIndex: 32,
      nowMs: T0 + 5 * MIN_MS,
      sourceTool: 'update_steps',
    });
    expect(isChecklistLedgerSettled(oldUnsettled)).toBe(false);
    expect(oldUnsettled.lastPlanTurnIndex).toBe(32);

    // After /compact, projection starts a fresh 4-step plan at lower turnIndex 19 (35 minutes later)
    const freshAfterCompact = applyChecklistUpdate({
      steps: [
        { title: '核查蒸馏逻辑与卡片渲染代码', status: 'done' },
        { title: '修复 TS 审阅退回过滤与规则归属', status: 'done' },
        { title: '修复 Swift 卡片摘要显示与测试', status: 'done' },
        { title: '全量验证并重启守护进程与应用', status: 'done' },
      ],
      turnIndex: 19,
      nowMs: T0 + 40 * MIN_MS,
      sourceTool: 'update_steps',
    });
    expect(freshAfterCompact.ledgerId).not.toBe(oldUnsettled.ledgerId);
    expect(freshAfterCompact.lastPlanTurnIndex).toBe(19);

    // 1) Cross-ledgerId merge MUST keep only the newer disjoint plan despite 19 < 32
    const mergedForward = mergeChecklistLedgers(oldUnsettled, freshAfterCompact);
    const mergedReverse = mergeChecklistLedgers(freshAfterCompact, oldUnsettled);
    expect(mergedForward?.ledgerId).toBe(freshAfterCompact.ledgerId);
    expect(mergedForward?.items).toHaveLength(4);
    expect(mergedForward?.lastPlanTurnIndex).toBe(19);
    expect(mergedReverse?.ledgerId).toBe(freshAfterCompact.ledgerId);
    expect(mergedReverse?.items).toHaveLength(4);

    // 2) Same-ledgerId polluted disk snapshot (minTurn == 19 on both sides, old items carry higher lastSeenTurnIndex 32)
    //    MUST self-heal via timestamp comparison and reset lastPlanTurnIndex back down to the clean items.
    const pollutedDisk = {
      ...freshAfterCompact,
      lastPlanTurnIndex: 32,
      items: [...freshAfterCompact.items, ...oldUnsettled.items],
    };
    const healed = mergeChecklistLedgers(pollutedDisk, freshAfterCompact);
    expect(healed?.items.map((i) => i.title)).toEqual(freshAfterCompact.items.map((i) => i.title));
    expect(healed?.lastPlanTurnIndex).toBe(19);
    expect(isChecklistLedgerSettled(healed)).toBe(true);
  });

  it('evaluates counterfactuals accurately for shadow_checklist_incomplete', () => {
    const ledger = applyChecklistUpdate({
      steps: [
        { title: '修改控制器', status: 'done' },
        { title: '补充单元测试', status: 'pending' },
      ],
      turnIndex: 1,
      nowMs: T0 + 1000,
    });
    const trace = evaluateShadowChecklistIncomplete({
      sessionId: 'sess-cf',
      agent: 'antigravity',
      ledger,
      nowMs: T0 + 5000,
    });
    expect(trace).not.toBeNull();
    expect(trace?.ruleId).toBe('shadow_checklist_incomplete');

    // Case 1: user chases unfinished item -> confirmed_waste
    const cfChased = evaluateShadowCounterfactual({
      trace: trace!,
      subsequentFacts: [
        {
          kind: 'user_prompt',
          id: 'u-next',
          parentId: null,
          ts: T0 + 20_000,
          text: '你漏了补充单元测试，继续做完吧',
        },
      ],
      evaluatedAt: T0 + 25_000,
    });
    expect(cfChased.status).toBe('confirmed_waste');

    // Case 2: user pivots to unrelated work without chasing -> self_recovered
    const cfPivot = evaluateShadowCounterfactual({
      trace: trace!,
      subsequentFacts: [
        {
          kind: 'user_prompt',
          id: 'u-pivot',
          parentId: null,
          ts: T0 + 20_000,
          text: '帮我新建一个首页 Banner 组件',
        },
        {
          kind: 'action_started',
          id: 'a-pivot',
          parentId: 'u-pivot',
          ts: T0 + 22_000,
          callId: 'c-1',
          tool: 'write_file',
          category: 'mutate',
          targetPath: 'src/Banner.tsx',
        },
      ],
      evaluatedAt: T0 + 30_000,
    });
    expect(cfPivot.status).toBe('self_recovered');
  });

  it('does not bleed stale checklist from earlier task (turnGap > 2 or timeGap > 20m) onto new turn and avoids 1-based turnNumber off-by-one', () => {
    const HOUR_MS = 60 * 60 * 1000;
    const MIN_MS = 60 * 1000;

    // Case 1: Same turn (turnIndex 0, wave.turnNumber 1) must NOT falsely tag missing_in_followup_turn
    const sameTurnEngine = new SessionEngine();
    sameTurnEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'sm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-same-turn',
        agentType: 'pi',
        cwd: '/repo/same',
      },
      { kind: 'user_prompt', id: 'su1', parentId: 'sm1', ts: T0 + 100, text: '做两步' },
      {
        kind: 'plan_updated',
        id: 'sp1',
        parentId: 'su1',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '第一步', status: 'done' },
          { title: '第二步', status: 'in_progress' },
        ],
      },
    ]);
    const sameTurnWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-same-turn',
        agentType: 'pi',
        cwd: '/repo/same',
        projectName: 'same',
        liveState: 'executing_tool',
        lastActivityAt: T0 + 5_000,
        headline: '执行中',
        projection: sameTurnEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(sameTurnWave?.turnNumber).toBe(1);
    expect(sameTurnWave?.checklistAudit?.isGateViolated).toBe(true);
    expect(
      sameTurnWave?.checklistAudit?.items.find((i) => i.title === '第二步')?.droppedReason,
    ).toBeUndefined();

    // Case 2: TRA-2165 reproduction — turnIndex 0 declared 7 steps 7h ago; turnIndex 4 ("推送吧.") has no planSteps
    const traEngine = new SessionEngine();
    traEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'tm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-tra-2165',
        agentType: 'pi',
        cwd: '/repo/tra',
      },
      { kind: 'user_prompt', id: 'tu0', parentId: 'tm1', ts: T0 + 100, text: '重构任务' },
      {
        kind: 'plan_updated',
        id: 'tp0',
        parentId: 'tu0',
        ts: T0 + 1_000,
        sourceTool: 'update_steps',
        steps: [
          { title: '步骤 1', status: 'done' },
          { title: '步骤 2', status: 'done' },
          { title: '步骤 3', status: 'skipped' },
        ],
      },
      { kind: 'assistant_note', id: 'ta0', parentId: 'tp0', ts: T0 + 90 * MIN_MS, text: '完成', stopReason: 'end_turn' },
      { kind: 'user_prompt', id: 'tu1', parentId: 'ta0', ts: T0 + 3 * HOUR_MS, text: '查一下日志' },
      { kind: 'assistant_note', id: 'ta1', parentId: 'tu1', ts: T0 + 3 * HOUR_MS + 10_000, text: '已查', stopReason: 'end_turn' },
      { kind: 'user_prompt', id: 'tu2', parentId: 'ta1', ts: T0 + 5 * HOUR_MS, text: '改下文案' },
      { kind: 'assistant_note', id: 'ta2', parentId: 'tu2', ts: T0 + 5 * HOUR_MS + 10_000, text: '已改', stopReason: 'end_turn' },
      { kind: 'user_prompt', id: 'tu3', parentId: 'ta2', ts: T0 + 6 * HOUR_MS, text: '跑下构建' },
      { kind: 'assistant_note', id: 'ta3', parentId: 'tu3', ts: T0 + 6 * HOUR_MS + 10_000, text: '已跑', stopReason: 'end_turn' },
      { kind: 'user_prompt', id: 'tu4', parentId: 'ta3', ts: T0 + 7 * HOUR_MS, text: '推送吧.' },
    ]);
    const traWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-tra-2165',
        agentType: 'pi',
        cwd: '/repo/tra',
        projectName: 'tra',
        liveState: 'executing_tool',
        lastActivityAt: T0 + 7 * HOUR_MS + 30_000,
        headline: '推送中',
        projection: traEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(traWave?.turnNumber).toBe(5);
    expect(traWave?.checklistAudit).toBeUndefined();
    expect(traWave?.planSteps).toBeUndefined();
    expect(traWave?.health).toBe('healthy');

    // Case 3: Short time gap (>2 turns) MUST still be treated as stale
    const turnGapEngine = new SessionEngine();
    turnGapEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'gm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-turn-gap',
        agentType: 'pi',
        cwd: '/repo/gap',
      },
      { kind: 'user_prompt', id: 'gu0', parentId: 'gm1', ts: T0 + 100, text: '初始任务' },
      {
        kind: 'plan_updated',
        id: 'gp0',
        parentId: 'gu0',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '旧步骤 1', status: 'done' },
          { title: '旧步骤 2', status: 'pending' },
        ],
      },
      { kind: 'user_prompt', id: 'gu1', parentId: 'gp0', ts: T0 + 1_000, text: '插话 1' },
      { kind: 'user_prompt', id: 'gu2', parentId: 'gu1', ts: T0 + 2_000, text: '插话 2' },
      { kind: 'user_prompt', id: 'gu3', parentId: 'gu2', ts: T0 + 3_000, text: '新任务 3' },
      {
        kind: 'action_started',
        id: 'ga3-s',
        parentId: 'gu3',
        ts: T0 + 3_100,
        callId: 'call-g3',
        tool: 'read_file',
        category: 'read',
        targetPath: 'README.md',
      },
      {
        kind: 'action_finished',
        id: 'ga3-e',
        parentId: 'ga3-s',
        ts: T0 + 3_500,
        callId: 'call-g3',
        tool: 'read_file',
        isError: false,
        durationMs: 400,
      },
      { kind: 'assistant_note', id: 'ga3', parentId: 'ga3-e', ts: T0 + 4_000, text: '完成', stopReason: 'end_turn' },
    ]);
    const turnGapWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-turn-gap',
        agentType: 'pi',
        cwd: '/repo/gap',
        projectName: 'gap',
        liveState: 'idle',
        lastActivityAt: T0 + 4_000,
        headline: '完成',
        projection: turnGapEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(turnGapWave?.turnNumber).toBe(4);
    expect(turnGapWave?.checklistAudit).toBeUndefined();
    expect(turnGapWave?.planSteps).toBeUndefined();
    expect(turnGapWave?.health).toBe('healthy');

    // Case 4: Small turn gap (1) but timeGap > 20m MUST be treated as stale
    const timeGapEngine = new SessionEngine();
    timeGapEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'xm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-time-gap',
        agentType: 'pi',
        cwd: '/repo/timegap',
      },
      { kind: 'user_prompt', id: 'xu0', parentId: 'xm1', ts: T0 + 100, text: '上午任务' },
      {
        kind: 'plan_updated',
        id: 'xp0',
        parentId: 'xu0',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '旧任务 A', status: 'done' },
          { title: '旧任务 B', status: 'pending' },
        ],
      },
      { kind: 'user_prompt', id: 'xu1', parentId: 'xp0', ts: T0 + 25 * MIN_MS, text: '下午新任务' },
      {
        kind: 'action_started',
        id: 'xa1-s',
        parentId: 'xu1',
        ts: T0 + 25 * MIN_MS + 100,
        callId: 'call-x1',
        tool: 'read_file',
        category: 'read',
        targetPath: 'README.md',
      },
      {
        kind: 'action_finished',
        id: 'xa1-e',
        parentId: 'xa1-s',
        ts: T0 + 25 * MIN_MS + 500,
        callId: 'call-x1',
        tool: 'read_file',
        isError: false,
        durationMs: 400,
      },
      { kind: 'assistant_note', id: 'xa1', parentId: 'xa1-e', ts: T0 + 26 * MIN_MS, text: '完成', stopReason: 'end_turn' },
    ]);
    const timeGapWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-time-gap',
        agentType: 'pi',
        cwd: '/repo/timegap',
        projectName: 'timegap',
        liveState: 'idle',
        lastActivityAt: T0 + 26 * MIN_MS,
        headline: '完成',
        projection: timeGapEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(timeGapWave?.turnNumber).toBe(2);
    expect(timeGapWave?.checklistAudit).toBeUndefined();
    expect(timeGapWave?.planSteps).toBeUndefined();
    expect(timeGapWave?.health).toBe('healthy');

    // Case 5: Mid-wave interruption within <= 2 turns AND <= 20m MUST still carry over
    const carryEngine = new SessionEngine();
    carryEngine.appendAll([
      {
        kind: 'session_meta',
        id: 'cm1',
        parentId: null,
        ts: T0,
        sessionId: 'sess-carry-2',
        agentType: 'pi',
        cwd: '/repo/carry2',
      },
      { kind: 'user_prompt', id: 'cu0', parentId: 'cm1', ts: T0 + 100, text: '主任务' },
      {
        kind: 'plan_updated',
        id: 'cp0',
        parentId: 'cu0',
        ts: T0 + 200,
        sourceTool: 'update_steps',
        steps: [
          { title: '主任务 1', status: 'done' },
          { title: '主任务 2', status: 'pending' },
        ],
      },
      { kind: 'user_prompt', id: 'cu1', parentId: 'cp0', ts: T0 + 5 * MIN_MS, text: '插话 1' },
      { kind: 'user_prompt', id: 'cu2', parentId: 'cu1', ts: T0 + 10 * MIN_MS, text: '插话 2' },
      {
        kind: 'action_started',
        id: 'ca2-s',
        parentId: 'cu2',
        ts: T0 + 10 * MIN_MS + 100,
        callId: 'call-c2',
        tool: 'read_file',
        category: 'read',
        targetPath: 'README.md',
      },
      {
        kind: 'action_finished',
        id: 'ca2-e',
        parentId: 'ca2-s',
        ts: T0 + 10 * MIN_MS + 500,
        callId: 'call-c2',
        tool: 'read_file',
        isError: false,
        durationMs: 400,
      },
      { kind: 'assistant_note', id: 'ca2', parentId: 'ca2-e', ts: T0 + 11 * MIN_MS, text: '答复', stopReason: 'end_turn' },
    ]);
    const carryWave = buildWorkspaceSummaries([
      {
        sessionId: 'sess-carry-2',
        agentType: 'pi',
        cwd: '/repo/carry2',
        projectName: 'carry2',
        liveState: 'idle',
        lastActivityAt: T0 + 11 * MIN_MS,
        headline: '答复',
        projection: carryEngine.getProjection(),
      },
    ])[0]?.waves[0];
    expect(carryWave?.turnNumber).toBe(3);
    expect(carryWave?.checklistAudit?.isGateViolated).toBe(true);
    expect(carryWave?.checklistAudit?.unresolvedCount).toBe(1);
    expect(carryWave?.health).toBe('watch');
  });
});
