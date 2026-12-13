# Milestone 6（Phase B）并行任务书 — 主 / 子 Agent 多导联心电监护（实时拓扑 + 按树归因 + 跨代理核验）

> **执行说明（面向 `/goal` 自主交付）**：本任务书按 **「线性契约锁定 → 两轮文件互斥并行实现 → macOS 原地升级与全量验收」** 拆解。所有 Stage 均配有自动化验收命令，无需用户逐步手工验收；完成后由主控统一补跑全量门禁，**严禁擅自执行 `git commit` 或 `git push`**。

---

## 一、产品目标与已冻结决策

本阶段定位：**把单会话“扁平子任务清单”升级为多 Agent 协同的“多导联心电监护图”**，在并行派发多个子代理（Antigravity Subagent / Swarm / Claude Code / Codex / Pi Workers）时，一眼看穿谁在拖慢全局、钱和时间花在哪个节点、哪个子代理口头交差却没验真。

已冻结的产品决策：
1. **安全定向纠偏（1A）**：不对失控子代理做跨宿主进程强杀（各宿主进程模型差异大，强杀易连带拖崩主控）；在多导联 UI 上针对问题节点提供 **「一键复制定向纠偏指令」**（精准携带子代理身份、卡点/报错/未验真证据、涉及文件，以及给主控的建议处理动作），零误伤风险。
2. **原地进化 `SubtasksSection`（克制 UI，零新窗口膨胀）**：不新增厚重独立拓扑窗口，直接在刘海详情卡片的 `WaveSubtasksSection` 原地升级。单会话无子代理时 100% 保持原样零干扰；出现并行/嵌套子代理时自动展开紧凑的多导联因果树。
3. **与 M5 `Trace Ledger` 闭环联动**：跨代理核验抓到的「改源码零验真交差」与「并行静默短板卡死」，自动以 `shadow` 模式记入 M5 的 `Runtime Trace Ledger`（支持 UI 点「依据 / 标为误报」及 CLI `immune-audit` 统一记账），并纳入 Golden 回归集锁死 0 误报。
4. **贴合真实协作流的防误报红线**：
   - 纯调研/只读子代理（`mutatedSourceFiles === 0` 或仅改豁免文档/配置）绝不标红；
   - 若子代理改完代码后，由**主控在子节点结束后统一补跑对应技术栈验真并通过**，视作「已由主控统一验真」（`verified_pass`），绝不误骂子代理。

---

## 二、不可逾越的架构与工程红线

1. **六边形纯度（`npm run check:purity` 必须 0 违例）**：
   - `src/domain/**` 严禁 import `node:*`、`../adapters/*`、`../app/*`、`../ports/*`；
   - `src/ports/**` 只能从 `../domain/types.js` 引入领域类型；
   - 所有共享 DTO 一律先定义在 `src/domain/types.ts`，保持 100% 向后兼容（新增字段全部可选）。
2. **零 LLM 依赖（Layer 2 纯确定性）**：
   - 因果建树、关键路径、短板识别、Token/费用占比、跨代理核验与定向纠偏文案**全部采用确定性算法（0 Token）**，严禁调用任何模型。
3. **工程与渲染规范**：
   - 全程 TypeScript `strict: true`，ESM `NodeNext` 相对路径带 `.js` 扩展名；
   - macOS 26 渲染红线：SwiftUI 视图禁止使用 `.blur(...)` 和 `.compositingGroup()`；
   - 严禁擅自执行 `git commit` 或 `git push`；
   - macOS 本地构建与重启统一走 `cd macos && mcak dev`。

---

## 三、执行拓扑图（线性依赖 vs 文件互斥并行）

```mermaid
flowchart LR
  S0["Stage 0 · 线性\n因果树与核验契约锁定\n(主控独占)"]
  T1A["Stage 1 · Track 1A\n因果建树 + 关键路径\n与按树归因引擎\n(并行 Worker)"]
  T1B["Stage 1 · Track 1B\n跨代理事实核验器\n+ 安全定向纠偏生成\n(并行 Worker)"]
  T2A["Stage 2 · Track 2A\nWorkWave 装配 + 导出\n+ M6 Golden 用例\n(并行 Worker)"]
  T2B["Stage 2 · Track 2B\nDaemon 拓扑 Trace 联动\n+ CLI 拓扑审计视图\n(并行 Worker)"]
  S3["Stage 3 · 线性收口\nmacOS 多导联 UI 原地升级\n+ 全量门禁 + mcak dev\n(主控验收)"]

  S0 --> T1A
  S0 --> T1B
  T1A --> T2A
  T1B --> T2A
  T1A --> T2B
  T1B --> T2B
  T2A --> S3
  T2B --> S3
```

---

## 四、分阶段任务书与文件所有权

### Stage 0（线性 · 必须先完成）：锁定多导联因果树与跨代理核验契约
**执行角色**：主控 Agent 单独完成，通过 `npm run check:purity && npm run typecheck` 后再进入 Stage 1。

- **独占文件**：
  - `src/domain/types.ts`
- **交付契约（只增不改既有字段，保持 100% 向后兼容）**：
  1. 新增多导联拓扑与核验类型：
     - `AgentTopologyNodeKind = 'orchestrator' | 'worker' | 'in_session_subagent'`
     - `AgentTopologyNodeStatus = 'running' | 'stalled' | 'slow' | 'waiting_user' | 'done' | 'failed' | 'aborted'`
     - `SubagentReconciliationVerdict = 'verified_pass' | 'unverified_claim' | 'failing_claim' | 'read_only' | 'in_progress' | 'unknown'`
     - `SubagentReconciliationReport`：
       - `verdict: SubagentReconciliationVerdict`
       - `summary: string`（1 行人话核验结论，如 `"改 3 文件 · 末次改动后 0 次验真"` / `"已由主控统一验真"` / `"只读调研"`）
       - `claimedCompleted: boolean`
       - `mutatedSourceFiles: number`
       - `uncoveredStacks?: readonly TechStack[]`
       - `verifyPassCount: number`
       - `verifyFailCount: number`
       - `verifiedByOrchestrator?: boolean`
       - `citedFactIds?: readonly string[]`
       - `traceId?: string`（M5 联动回挂字段）
     - `AgentTopologyNodeAttribution`：
       - `elapsedMs: number`
       - `activeMs: number`
       - `blockedMs: number`
       - `durationShare: number`（`0..1`）
       - `totalTokens?: number`
       - `tokenShare?: number`（`0..1`）
       - `estimatedCostUsd?: number`
       - `costShare?: number`（`0..1`）
       - `contextFillRatio?: number`（`0..1`）
       - `isCriticalPath: boolean`
       - `isBottleneck: boolean`
       - `bottleneckReason?: string`
     - `AgentTopologyNode`：
       - `id: string`（子会话用 `sessionId`，内置 subagent 用 `subagent:<id>`）
       - `parentId?: string`（根节点 `undefined`，支持任意深度嵌套）
       - `depth: number`（根节点 `0`，一级子代理 `1`，孙子代理 `2+`）
       - `kind: AgentTopologyNodeKind`
       - `sessionId?: string`
       - `agentType: string`
       - `label: string`
       - `taskSnippet?: string`
       - `status: AgentTopologyNodeStatus`
       - `phase: EpisodePhase`
       - `health: HealthLevel`
       - `startedAt: number`
       - `endedAt?: number`
       - `errorCount: number`
       - `touchedFiles: readonly string[]`
       - `conflictingFiles?: readonly string[]`
       - `stalledDetail?: string`
       - `attribution: AgentTopologyNodeAttribution`
       - `reconciliation: SubagentReconciliationReport`
       - `remediationPrompt?: string`
     - `AgentTopologySummary`：
       - `totalNodes: number`
       - `maxDepth: number`
       - `runningNodes: number`
       - `stalledNodes: number`
       - `discrepancyNodes: number`（核验标红节点数：`unverified_claim` + `failing_claim`）
       - `criticalPathNodeIds: readonly string[]`
       - `criticalPathMs: number`
       - `bottleneckNodeId?: string`
       - `bottleneckSummary?: string`
     - `AgentTopologyTree`：
       - `waveId: string`
       - `rootNodeId: string`
       - `nodes: readonly AgentTopologyNode[]`（前序拓扑排序：父节点紧跟子节点，前端零重排直接渲染缩进）
       - `summary: AgentTopologySummary`
  2. 增量扩展现有结构（全部可选，零破坏）：
     - `WaveWorkerSummary` 增加 `readonly parentSessionId?: string;`
     - `WorkWave` 增加 `readonly topology?: AgentTopologyTree;`
     - `ImmuneRuleId` 联合类型增补 `'shadow_subagent_unverified_claim' | 'shadow_subagent_silent_stall'`
- **Stage 0 验收**：`npm run check:purity && npm run typecheck` 全绿。

---

### Stage 1（两路严格文件互斥并行 · 可同时派发 Hydrogen 子任务）

> **并发纪律**：Track 1A 与 Track 1B **零文件重叠**，严禁修改 Stage 0 已锁定的 `src/domain/types.ts` 或互相修改对方文件。

#### Track 1A：因果拓扑树构建 + 关键路径与按树归因引擎（B1 + B2）
- **独占文件**：
  - `src/domain/agent-topology.ts`（新建）
  - `tests/domain/agent-topology.test.ts`（新建）
- **禁止修改**：`src/domain/types.ts`、`src/domain/work-wave.ts`、`src/domain/wave-telemetry.ts`、`src/adapters/**`、`src/app/**`（仅可只读 import `types.ts`、`wave-telemetry.ts`、`command-slo.ts` 的纯函数）。
- **核心需求**：
  1. 导出纯函数 `buildAgentTopologyTree(input: BuildAgentTopologyTreeInput): AgentTopologyTree | undefined`：
     - 输入包含：`waveId`、`nowMs`、`orchestratorSessionId?`、`workers`（含 `sessionId`、`parentSessionId?`、`role?`、`agentType`、`label`、`taskSnippet?`、`liveState`、`isRunning`、`health`、`phase`、`startedAt`、`endedAt?`、`errorCount`、`touchedFiles`、`stalledDetail?`、`stalledActionability?`、`turn?: TurnProjection`）、`inSessionSubagents?: readonly SubagentActivity[]`、`fileConflicts?: readonly FileConflictDetail[]`、`reconcileNode?: (ctx) => { reconciliation: SubagentReconciliationReport; remediationPrompt?: string }`（支持由外部注入 Track 1B 核验器，无注入时提供保守默认占位，保证两轨完全解耦可独立单测）；
     - 仅当参与节点数 `>= 2`（例如主控 + 至少 1 个子代理/内置 subagent，或 ≥2 并行 worker）时产出 `AgentTopologyTree`；纯单会话（无任何子代理）直接返回 `undefined`，避免无谓开销。
  2. **任意深度建树 + 去重 + 防环**：
     - 优先按 `parentSessionId` 建立父子边（支持 `主控 → 子代理 → 孙子代理` 多层嵌套）；若某 worker 无显式 `parentSessionId` 但存在 `orchestrator` 节点，则自动挂在主控下；
     - 过滤掉已由真实子会话 `worker` 表达的重复 `inSessionSubagents`（对齐 `work-wave.ts` 的 ID/名称去重语义）；
     - 严格环检测（若出现异常互相引用，自动断环挂到主控或虚拟根）并输出稳定的**前序拓扑序**（同层按 `startedAt` 升序、`id` 字典序兜底）。
  3. **关键路径（Critical Path）与木桶短板（Bottleneck）归因**：
     - 精确计算每节点 `elapsedMs`、`blockedMs`（卡死/等待时长）、`activeMs` 与 `durationShare`；
     - 自底向上计算最长耗时链条，标出 `criticalPathNodeIds`、`criticalPathMs` 与每节点 `isCriticalPath`；
     - 确定性短板判定（仅标 1 个最突出的瓶颈节点 `bottleneckNodeId`）：
       - 优先级 1：存在 `stalled` 节点（优先阻塞最长者），输出如 `"阻塞 4m 10s · 拖慢整波进度"`；
       - 优先级 2：并行子节点 ≥ 2 且某子节点 `elapsedMs >= 60_000`、`durationShare >= 0.45` 且超过同层兄弟耗时中位数 `>= 1.8x`，输出如 `"耗时占比 68% · 明显慢于其他并行分支"`；
     - 汇总 `summary.bottleneckSummary`（1 行人话结论，如 `"Track 2B 拖慢整波（阻塞 3m 20s）"`）。
  4. **按树拆分 Token / 费用 / 上下文水位**：
     - 复用 `lookupModelSpec` 从每个节点的 `turn.telemetry` 计算 `totalTokens`、`estimatedCostUsd`、`contextFillRatio`，并计算占整波总量的 `tokenShare` / `costShare`（无遥测数据时保持 `undefined`，严禁编造数值）。
  5. **文件冲突映射**：
     - 从传入 `fileConflicts` 反查每个节点涉及的并发写冲突路径，填入 `node.conflictingFiles`。
- **验收命令**：`npm run check:purity && npx vitest run tests/domain/agent-topology.test.ts`（覆盖单会话返回 `undefined`、2 层主从并行、3 层孙子代理嵌套、循环父引用断环、关键路径计算、短板/卡死节点高亮、Token/费用占比拆分、文件写冲突标注）。

#### Track 1B：跨代理事实核验器 + 安全定向纠偏生成器 + M5 Trace 桥接纯函数（B3 + 安全 1A）
- **独占文件**：
  - `src/domain/subagent-reconciler.ts`（新建）
  - `tests/domain/subagent-reconciler.test.ts`（新建）
- **禁止修改**：`src/domain/types.ts`、`src/domain/agent-topology.ts`、`src/domain/work-wave.ts`、`src/adapters/**`、`src/app/**`（仅可只读 import `types.ts`、`quality-guard.ts`、`immune-trace.ts` 的纯函数）。
- **核心需求**：
  1. 导出纯函数 `reconcileSubagentNode(input: ReconcileSubagentNodeInput): SubagentReconciliationReport`：
     - 正在运行 / 等待中（`status === 'running' | 'stalled' | 'slow' | 'waiting_user'`）：返回 `verdict: 'in_progress'`，`claimedCompleted: false`；
     - 只读调研或仅修改豁免文档/配置文件（复用 `isExemptDocOrConfigPath` 判定非豁免源码改动数为 0）：返回 `verdict: 'read_only'`，**绝不标红误报**；
     - 已结束且修改了非豁免项目源码：
       - 若节点自身 `deliveryReceipt.verdict === 'verified_pass'`（或末次改动后对应技术栈已校验通过）：返回 `verdict: 'verified_pass'`；
       - **主控兜底验收防误报**：若节点自身未跑测试，但传入的 `orchestratorVerify` 显示主控在 `node.endedAt` 之后针对节点全部改动技术栈跑过校验且通过，返回 `verdict: 'verified_pass'`、`verifiedByOrchestrator: true`、`summary: '改 N 文件 · 已由主控统一验真'`；
       - 若节点末次校验失败（`deliveryReceipt.verdict === 'failing_exit'` 或 `status === 'failed'`）：返回 `verdict: 'failing_claim'`，给出清晰失败摘要；
       - 若改动了非豁免项目源码、无主控兜底且匹配技术栈校验为 0（`unverified_mutation`）：返回 `verdict: 'unverified_claim'`，带上 `uncoveredStacks` 与人话摘要（如 `"改 2 个 TS 文件 · 末次改动后 0 次编译/单测验真"`）。
  2. 导出纯函数 `buildTargetedRemediationPrompt(node: AgentTopologyNode, context?: { waveTitle?: string }): string | undefined`（严格执行 **1A 安全定向纠偏**）：
     - 健康节点（无卡死、无核验异常、无失败、无文件写冲突）直接返回 `undefined`；
     - 问题节点按根因优先级生成简洁可直接贴给主控的结构化中文指令（不含粗暴杀进程命令，引导主控精准纠偏或优雅终止重派）：
       - `stalled`：点名子代理名称/短 ID + 阻塞时长与卡住细节 + 要求主控检查该子代理是否卡死并决定发消息纠偏或安全终止重派（不打断其他健康分支）；
       - `unverified_claim` / `failing_claim`：点名子代理 + 改动文件清单 + 缺失/失败的技术栈验真命令建议（复用 `formatTechStackVerifyHint`），要求主控在合并结论前补跑验真或打回补修；
       - `conflictingFiles`：点名子代理 + 并发写冲突文件路径，要求主控暂停重叠写入并重新划分文件所有权。
  3. 导出纯函数 `evaluateTopologyShadowTraces(tree: AgentTopologyTree, meta: TopologyTraceMeta): readonly ImmuneTraceRecord[]`：
     - 遍历拓扑树，为每个 `unverified_claim` / `failing_claim` 节点生成 `ruleId: 'shadow_subagent_unverified_claim'` 的标准 `ImmuneTraceRecord`（`category: 'immune_shadow'`, `mode: 'shadow'`，复用 `buildDeterministicTraceId` 幂等生成 `traceId`）；
     - 为每个 `status === 'stalled' && attribution.isBottleneck` 节点生成 `ruleId: 'shadow_subagent_silent_stall'` 的 `ImmuneTraceRecord`；
     - 只读节点与已由主控兜底验真节点产出 0 条 Trace。
- **验收命令**：`npm run check:purity && npx vitest run tests/domain/subagent-reconciler.test.ts`（覆盖只读调研不误报、纯改 `.md` 不误报、主控兜底验真不误报、未验真交差标红、失败交差标红、文件冲突与卡死定向纠偏文案生成、Shadow Trace 幂等生成）。

---

### Stage 2（两路严格文件互斥并行 · 依赖 Stage 1 全部通过）

> **并发纪律**：Track 2A（纯领域波次装配 + Golden）与 Track 2B（Daemon Trace 联动 + CLI）**零文件重叠**。Track 2B 直接从 `../../domain/subagent-reconciler.js` 引入函数，无需等待 Track 2A 更新 `src/domain/index.ts`。

#### Track 2A：WorkWave 拓扑装配 + 领域导出 + M6 Golden 回归用例
- **独占文件**：
  - `src/domain/work-wave.ts`（最小增量：在 `buildWorker` 透传 `parentSessionId`；在并行波次、主从编排波次及含 `subagents` 的波次拼装末尾调用 `buildAgentTopologyTree` + `reconcileSubagentNode` + `buildTargetedRemediationPrompt`；并在 `fileConflicts` 写回波次时同步刷新拓扑冲突与纠偏文案）
  - `src/domain/index.ts`（补齐 `agent-topology.js` 与 `subagent-reconciler.js` 导出）
  - `tests/domain/work-wave-topology.test.ts`（新建）
  - `tests/golden/golden-eval.ts`（新增 Golden 分类 `'multi_agent_topology'` 评估支持）
  - `tests/golden/cases.ts`（新增 3 条 M6 Golden 用例）
- **禁止修改**：`src/app/**`、`src/adapters/**`、`macos/**`。
- **核心需求**：
  1. `work-wave.ts` 在所有产生多节点或内置子代理的波次上稳定产出 `wave.topology`，单会话无子代理时严格保持 `topology: undefined`（零回归、零噪音）；
  2. 传入主控波次自身的 `deliveryReceipt` 信息用于“主控兜底验真”防误报；
  3. Golden 用例集新增 3 条确定性用例（总计扩充至 22 条，0 FP / 0 FN）：
     - Case #20：主控派 3 个并行子代理，其中 1 个卡死成为关键路径短板 → 精准识别 `bottleneckNodeId` 与定向纠偏指令；
     - Case #21：子代理修改源码但零验真即回报完成（且主控未补跑验真）→ 精准标红 `unverified_claim` 并触发 `shadow_subagent_unverified_claim`；
     - Case #22（负例）：纯只读调研子代理 + 仅改文档子代理 + 主控统一验真场景 → 严格 0 标红、0 误报。
- **验收命令**：`npm run check:purity && npm run typecheck && npx vitest run tests/domain/work-wave-topology.test.ts tests/domain/work-wave.test.ts && npm run eval:golden`。

#### Track 2B：Daemon 拓扑 Trace 联动记账 + CLI 拓扑查看命令
- **独占文件**：
  - `src/app/daemon/immune-trace-coordinator.ts`（新增 `decorateWorkspacesWithTopologyTraces(workspaces)`）
  - `src/app/live-daemon.ts`（仅在 `getWorkspaces()` 中紧接 `decorateWorkspacesWithHygieneTraces` 串接 `decorateWorkspacesWithTopologyTraces`，严禁顺手重构无关逻辑）
  - `src/app/immune-cli.ts`（新增多代理拓扑摘要输出 `runTopologySummaryCli`，同时验证 `immune-audit` 兼容两条新规则）
  - `src/app/cli.ts`（注册 `topology` 子命令及 `--json` 参数与 help 说明）
  - `tests/app/topology-daemon-integration.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/adapters/**`、`macos/**`。
- **核心需求**：
  1. `ImmuneTraceCoordinator.decorateWorkspacesWithTopologyTraces(workspaces)`：
     - 遍历各工作区波次的 `wave.topology`，调用 `evaluateTopologyShadowTraces` 去重写入 `SqliteImmuneTraceStore`（幂等去重，避免每次快照刷新重复写库）；
     - 将对应 `traceId` 回填至树节点的 `reconciliation.traceId`，供 macOS UI 点击「依据 / 标为误报」闭环回查；
  2. `vigil topology [--since-days 7] [--json]` CLI 命令：
     - 从本地 `SqliteImmuneTraceStore` 汇总近期多代理拓扑核验记录（各规则命中数、涉及子代理/项目、最新未验真/卡死短板明细与对应 `traceId`），便于直接配合 `vigil immune-trace <traceId>` 和 `vigil golden export <traceId>` 复盘。
- **验收命令**：`npm run typecheck && npx vitest run tests/app/topology-daemon-integration.test.ts tests/app/immune-trace-coordinator.test.ts tests/app/immune-cli.test.ts`。

---

### Stage 3（线性收口 · macOS 多导联原生 UI 升级 + 全量验收门禁）

**执行角色**：主控 Agent 统筹（可派 1 个 macOS Hydrogen 子任务专注 Swift 侧实现，主控统一复审、跑全量门禁并执行 `mcak dev`）。

- **改动范围（macOS 26 渲染红线：严禁 `.blur(...)`、`.compositingGroup()`）**：
  1. `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`：
     - 新增 `AgentTopologyNodeKind`、`AgentTopologyNodeStatus`、`SubagentReconciliationVerdict`、`SubagentReconciliationReport`、`AgentTopologyNodeAttribution`、`AgentTopologyNode`、`AgentTopologySummary`、`AgentTopologyTree`（全部稳健 Codable 解码，兼容未知枚举值兜底）；
     - `WorkWave` 增加可选 `let topology: AgentTopologyTree?`；`WaveWorkerSummary` 增加可选 `let parentSessionId: String?`。
  2. `macos/Sources/AgentPulseNotch/Views/WaveSubsections.swift`：
     - 原地升级 `WaveSubtasksSection`：
       - **有 `wave.topology`（且 `nodes.count >= 2`）时**：
         - 折叠顶栏：清爽统计节点数（如 `3 节点 · 1 进行中 · 2 完成`），仅在出现短板/核验异常时附加克制状态胶囊（如 `1 短板` / `1 未验真`）；
         - 展开树体：按 `node.depth` 缩进绘制轻量树枝引导线，单行紧凑展示「状态灯 + 角色名 + 关键路径/短板轻标 + 耗时（占比）/ Token 费用微标 + 核验状态标」；
         - 问题节点行尾（克制不拥挤）：提供 **「复制纠偏」** 小按钮（点击将 `node.remediationPrompt` 写入剪贴板并轻提示已复制）；若 `node.reconciliation.traceId != nil`，提供极轻 **「依据」** / **「误报」** 触发，直接复用 M5 `PulseStore` 的 `fetchImmuneTraceDetail` 与 `submitImmuneTraceFeedback`；
       - **无 `wave.topology` 时**：100% 回退现有扁平渲染逻辑，零破坏兼容旧快照。
  3. `macos/Sources/AgentPulseNotch/Views/WaveCardView.swift`：
     - 为 `WaveSubtasksSection` 透传剪贴板轻提示与可选 Trace 依据/误报回调，保持现有头部与通栏换窗卡片视觉层级不变。
  4. `macos/Tests/AgentPulseProtocolTests/AgentTopologyUITests.swift`（新建）：
     - 覆盖 `AgentTopologyTree` JSON 解码（含旧快照无 `topology` 字段兼容）、多层缩进结构、短板与核验异常汇总统计、仅问题节点展示「复制纠偏」、只读节点零标红、以及回退扁平模式兼容性。
  5. 文档状态同步：验收全绿后将 `docs/ROADMAP.md` 中 Milestone 6 各项勾选为 `[x]`。

- **最终全量验收门禁（全部绿灯才算 M6 交付完成）**：
  1. `npm run check:purity`
  2. `npm run typecheck`
  3. `npm run build`
  4. `npm run eval:golden`（含 M6 新增 3 条多导联用例，0 FP / 0 FN）
  5. `npm run test:pulse`
  6. `npm run test:smartflow`
  7. `swift test --package-path macos --filter "AgentTopologyUITests|ProtocolDecodingTests|WaveCardVisualHierarchyTests|SessionHygieneTests|PulseStoreInteractionTests"`
  8. 本机生效验证：`cd macos && mcak dev`（验证构建、固定证书签名无 cdhash、TCC 锚定稳定、优雅重启），并确认本地 daemon 正常加载新构建；**严禁 `git commit` / `git push`**。
