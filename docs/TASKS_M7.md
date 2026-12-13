# Milestone 7（Phase C）并行任务书 — 原子级飞行黑匣子（Flight Recorder）+ 铁证免疫系统转正

> **执行说明（面向 `/goal` 自主交付）**：本任务书按 **「Stage 0 线性契约锁定 → Stage 1 三路互斥并行 → Stage 2 跨栈互斥并行 → Stage 3 macOS 双视图互斥并行 + 全量门禁与实机重启」** 编排。所有 Stage 均配有自动化验收命令，无需用户逐步手工介入；**全程严禁执行 `git commit` 或 `git push`**，所有单测必须使用隔离临时目录与临时 SQLite/Git 仓库，严禁触碰用户真实 `~/.smartflow/trace.db`、`~/.agentpulse/`、`~/.vigil/`。

---

## 一、产品目标与已冻结决策（1A + 2A + 3A）

本里程碑完成 Vigil 从「心电监护仪」到「运行时安全超管 & 免疫系统」的最后一块核心闭环——**让每一次长任务拥有多锚点物理安全绳，并让铁证免疫规则在黑匣子兜底与 Shadow 追溯护航下可控转正**：

1. **C1 · 多锚点零污染黑匣子录制（Multi-Anchor Flight Recorder）**：
   - 将现有 `refs/vigil/checkpoints/*` 从“仅波次开始”升级为 **4 类关键锚点流**：
     - `wave_start`（波次开始前）
     - `pre_compact`（上下文压缩前）
     - `pre_subagent_merge`（子代理完工合流前）
     - `pre_immune_action`（免疫软拦截/熔断触发前）
   - 每枚锚点记录人话标签、`FactEvent` 帧区间、多代理拓扑摘要与相对上一锚点的 Diff 摘要；维持 **100% 零仓库污染**（绝不修改真实 `.git/index`、`HEAD`、`git log`、`git stash`），对无代码变化的连续锚点复用 `treeSha` 防膨胀，自动容量回收（上限 40 枚常规锚点 + 保护安全快照与最新 `wave_start`）。
2. **C2 · 时间轴回溯与一键「回滚 + 净身续跑」（Decision 1A）**：
   - 嵌在灵动岛现有波次卡片（`WaveCardView`）内，默认折叠为单行 **`黑匣子 · N 个锚点 ▾`**（无锚点/非 Git 项目自动隐藏，零视觉噪音）。
   - 展开后按时间轴浏览全部锚点，点选任意锚点即可查看相对当前工作区的精准差异预览（新增/修改/删除文件与有限 Patch 预览），支持两个确定性动作：
     - **「回滚到此锚点」**：按锚点与当前工作区真实差量安全还原（严格遵守 `.gitignore`，**回滚前强制先拍 `safety-*` 安全快照**，支持一键「撤销回滚」）；
     - **「回滚并复制净身续跑包」**：完成安全回滚后，自动生成基于该健康锚点的净身新窗交接包写入剪贴板，贴到新对话即可干净续跑。
3. **C3 · 铁证免疫规则分级转正与反事实精度收敛（Decision 2A + 3A）**：
   - 覆盖 3 条物理铁证规则，**默认全部保持 `影子观察（shadow · 只记不拦）`**：
     1. **死循环自动止血**（`shadow_loop_breaker`）：同一归一化命令 + 同一报错指纹第 4 次连撞时软拒（`deny`），将客观报错指纹与上次错误摘要喂回模型强制换思路；
     2. **改码零验真温和打回**（`shadow_unverified_stop`）：改动项目源码且对应技术栈验证次数为 0 即触发 `Stop` 时温和打回一次（**严格单波限流最多 1 次，第 2 次强制放行防死锁**；原生 Stop 拦截覆盖 Claude Code / Codex，Antigravity / Pi 降级为灵动岛强提醒 + Trace）；
     3. **毁证据 / 失控爆改熔断**（`shadow_evidence_tamper`）：命中 `--no-verify`、删测试文件、注入 `@ts-ignore`/`.skip`/净删 ≥2 断言，或单轮异常跨目录爆改扩散时，先拍 `pre_immune_action` 黑匣子安全快照再转 `confirm`（弹灵动岛 1 秒放行/拦停）。
   - **自由切换 + 提前试用（Decision 2A）**：按规则独立切换 `影子观察 | 软拦截`，即使本机影子样本未满 10 次也允许用户手动提前试用（仅附轻提示，不卡死开关），随时 1 键退回影子模式；同时升级 `evaluateShadowCounterfactual` 解决当前大量 `inconclusive` 悬置问题，让精准度/误报率账单真正收敛。
   - **零膨胀设置页集成（Decision 3A）**：并入 **「安全拦截 → Vigil 前置拦截」** 紧邻「内置安全护栏」，复用 `VigilCollapsibleSection` 与暗色分段控件，零新增顶层 Tab、零新增子 Tab、零文字风暴。

---

## 二、不可逾越的架构与工程红线

1. **六边形纯度（`npm run check:purity` 必须 0 违例）**：
   - `src/domain/**` 严禁 import `node:*`、`../adapters/*`、`../app/*`、`../ports/*`；
   - `src/ports/**` 只能从 `../domain/types.js` 引入领域类型；
   - 所有共享 DTO 一律先定义在 `src/domain/types.ts`。
2. **三层隔离与确定性**：
   - 黑匣子录制/回滚、免疫评估/软拦截、反事实回填 **100% 确定性算法（0 LLM 调用）**；
   - Hook 运行时路径必须 `<5ms`、原子写盘、严格 fail-open（任何 I/O 异常绝不拖垮或误拦宿主工具）。
3. **物理安全红线**：
   - Git 快照全程仅使用隔离临时 `GIT_INDEX_FILE` + `refs/vigil/checkpoints/*`，严禁污染 `.git/index`、`HEAD`、`git log`；
   - 任何回滚前必须先成功拍下 `safety-*` 安全快照，失败即中止；严禁删除或覆写 `.gitignore` 忽略文件；
   - `Stop` 软打回单波硬上限 **1 次**，绝对保证活性（liveness）与无死锁（deadlock freedom）。
4. **macOS 26 渲染与 SwiftUI 红线**：
   - 严禁 `.blur(`、`.compositingGroup(`、`.transition(.move(edge: .top))`、`matchedGeometryEffect`；
   - 严禁在外层 `ScrollView` 内对高度变化包裹 `withAnimation`；严禁在循环行挂 `.textSelection(.enabled)`；严禁亮色原生 `Menu`（`.menuStyle(.borderlessButton)`）；
   - 设置页延续渐进式披露规范，UI 文案严禁暴露 `shadow_loop_breaker` / `0-Token` / `L1–L3` 等内部术语。
5. **仓库与测试红线**：
   - 全程 TypeScript `strict: true`，ESM `NodeNext` 相对路径带 `.js` 扩展名；
   - **严禁擅自执行 `git commit` 或 `git push`**；
   - 全部单测使用 `mkdtempSync` / 临时 SQLite / 临时 Git 仓库，严禁污染用户真实数据目录。

---

## 三、执行拓扑图（4 阶段 · 严格文件互斥并行）

```mermaid
flowchart LR
  S0["Stage 0 · 线性\n共享 DTO / Port / IPC 契约锁定\n(主控独占)"]

  T1A["Stage 1 · Track 1A\n纯领域黑匣子 + 免疫反事实/爆改\n(Hydrogen 并行)"]
  T1B["Stage 1 · Track 1B\nGit 多锚点快照 / 差量 / 全树回滚\n(Hydrogen 并行)"]
  T1C["Stage 1 · Track 1C\nGuardConfig 模式开关 + 同步软拦截 Hook\n(Hydrogen 并行)"]

  T2A["Stage 2 · Track 2A (TS)\nDaemon 多锚点埋点 + IPC + CLI\n(Hydrogen 并行)"]
  T2B["Stage 2 · Track 2B (Swift)\nSwift 协议 / Store / 净身续跑引擎\n(Hydrogen 并行)"]

  T3A["Stage 3 · Track 3A (Swift UI)\n灵动岛波次卡内嵌黑匣子时间轴\n(Hydrogen 并行)"]
  T3B["Stage 3 · Track 3B (Swift UI)\n安全拦截页免疫演练与转正开关\n(Hydrogen 并行)"]

  FIN["Stage 3 收口 · 线性\n全量 TS/Swift/Golden 门禁\n+ Daemon & mcak dev 重启 + Roadmap\n(主控验收)"]

  S0 --> T1A
  S0 --> T1B
  S0 --> T1C
  T1A --> T2A
  T1B --> T2A
  T1C --> T2A
  S0 --> T2B
  T2A --> FIN
  T2B --> T3A
  T2B --> T3B
  T3A --> FIN
  T3B --> FIN
```

---

## 四、分阶段任务书与文件所有权

### Stage 0（线性 · 必须先完成）：锁定共享类型契约、端口与 IPC 协议
**执行角色**：主控 Agent 单独完成，通过 `npm run check:purity && npm run typecheck` 后再启动 Stage 1。

- **独占文件**：
  - `src/domain/types.ts`
  - `src/ports/index.ts`
  - `src/ports/live.ts`
- **交付契约（只增不破坏既有字段，100% 向后兼容）**：
  1. **`src/domain/types.ts`**：
     - **黑匣子多锚点 DTO**：
       - `FlightAnchorKind = 'wave_start' | 'pre_compact' | 'pre_subagent_merge' | 'pre_immune_action'`
       - `FlightAnchorFactRange`：`fromFactId?: string`、`toFactId?: string`、`factCount: number`、`firstTimestamp?: number`、`lastTimestamp?: number`
       - `FlightAnchorDiffSummary`：`changedFileCount: number`、`addedCount: number`、`modifiedCount: number`、`deletedCount: number`、`sampleFiles: readonly string[]`
       - `FlightAnchorTopologySummary`：`totalNodes: number`、`runningNodes: number`、`blockedNodes: number`、`activeNodeLabels: readonly string[]`
       - `FlightAnchorEntry`：`checkpointId: string`、`waveId: string`、`sessionId?: string`、`anchorKind: FlightAnchorKind`、`label: string`、`capturedAt: number`、`treeSha: string`、`status: WaveCheckpointStatus`、`noCodeDiff?: boolean`、`canUndoRollback: boolean`、`safetyCheckpointId?: string`、`factRange?: FlightAnchorFactRange`、`topologySummary?: FlightAnchorTopologySummary`、`diffFromPrev?: FlightAnchorDiffSummary`、`diffVsCurrent?: FlightAnchorDiffSummary`
       - `FlightTimelineSnapshot`：`cwd: string`、`repoRoot?: string`、`waveId?: string`、`sessionId?: string`、`generatedAt: number`、`totalAnchors: number`、`anchors: readonly FlightAnchorEntry[]`、`latestRollbackAnchorId?: string`
       - `FlightAnchorDiffFile`：`path: string`、`changeKind: 'added' | 'modified' | 'deleted'`、`additions: number`、`deletions: number`、`patchPreview?: string`
       - `FlightAnchorDiffResult`：`ok: boolean`、`checkpointId: string`、`compareTarget: 'working_tree' | 'previous_anchor'`、`totalChangedFiles: number`、`files: readonly FlightAnchorDiffFile[]`、`truncated: boolean`、`summary: string`、`error?: string`
       - 在既有 `WaveCheckpointInfo` 上增补可选字段：`anchorCount?: number`、`latestAnchorKind?: FlightAnchorKind`、`latestAnchorLabel?: string`。
     - **免疫转正模式 DTO**：
       - `ImmuneRuleExecutionMode = 'shadow' | 'soft_block'`
       - `GraduatableImmuneRuleId = 'shadow_loop_breaker' | 'shadow_unverified_stop' | 'shadow_evidence_tamper'`
       - `ImmuneRuleModeMap`：`readonly shadow_loop_breaker: ImmuneRuleExecutionMode`、`readonly shadow_unverified_stop: ImmuneRuleExecutionMode`、`readonly shadow_evidence_tamper: ImmuneRuleExecutionMode`
       - `ImmuneSoftBlockAction = 'deny' | 'confirm' | 'stop_block'`
       - `ImmuneSoftBlockDecision`：`ruleId: GraduatableImmuneRuleId`、`action: ImmuneSoftBlockAction`、`reason: string`、`feedbackPrompt: string`、`traceId: string`、`requiresSafetyCheckpoint: boolean`、`safetyCheckpointId?: string`
       - 在既有 `ImmuneRuleAuditStats` 增补可选字段：`executionMode?: ImmuneRuleExecutionMode`、`graduationGapReason?: string`；在既有 `ImmuneAuditSummarySnapshot` 增补可选字段：`activeModes?: ImmuneRuleModeMap`。
  2. **`src/ports/index.ts`**（严格只从 `../domain/types.js` 引入类型）：
     - 新增 `WaveCheckpointCaptureOptions`：`anchorKind?: FlightAnchorKind`、`sessionId?: string`、`label?: string`、`factRange?: FlightAnchorFactRange`、`topologySummary?: FlightAnchorTopologySummary`、`dedupeUnchangedTree?: boolean`。
     - 在 `WaveCheckpointPersistedSummary` 增补可选字段：`anchorKind?: FlightAnchorKind`、`sessionId?: string`、`label?: string`、`treeSha?: string`、`noCodeDiff?: boolean`、`factRange?: FlightAnchorFactRange`、`topologySummary?: FlightAnchorTopologySummary`、`diffFromPrev?: FlightAnchorDiffSummary`、`safetyCheckpointId?: string`。
     - 扩展 `WaveCheckpointPort`：
       - `capture(cwd: string, waveId: string, options?: WaveCheckpointCaptureOptions): Promise<WaveCheckpointCaptureResult | null>`
       - `diffFromAnchor?(cwd: string, checkpointId: string, options?: { readonly compareToCheckpointId?: string; readonly maxFiles?: number; readonly maxPatchChars?: number }): Promise<FlightAnchorDiffResult>`
       - `rollbackToAnchor?(cwd: string, checkpointId: string, options?: { readonly filePaths?: readonly string[] }): Promise<WaveCheckpointRollbackResult>`
  3. **`src/ports/live.ts`**：
     - Client -> Server 新增：
       - `flight_timeline_list`：`requestId: string`、`cwd: string`、`waveId?: string`、`sessionId?: string`、`limit?: number`
       - `flight_anchor_diff`：`requestId: string`、`cwd: string`、`checkpointId: string`、`compareToCheckpointId?: string`
       - `flight_rollback_anchor`：`requestId: string`、`cwd: string`、`checkpointId: string`、`waveId?: string`、`filePaths?: readonly string[]`、`reason?: string`
       - `runtime_guardrail_config` 增补可选字段：`immuneRuleModes?: Partial<ImmuneRuleModeMap>`
     - Server -> Client 新增：
       - `flight_timeline_result`：`requestId: string`、`snapshot: FlightTimelineSnapshot`
       - `flight_anchor_diff_result`：`requestId: string`、`diff: FlightAnchorDiffResult`
       - `flight_rollback_result`：`requestId: string`、`result: WaveCheckpointRollbackResult`、`timeline?: FlightTimelineSnapshot`
     - `PulseIpcServerHandlers` 增补可选回调：`onFlightTimelineList`、`onFlightAnchorDiff`、`onFlightRollbackAnchor`。
- **Stage 0 验收**：`npm run check:purity && npm run typecheck` 全绿。

---

### Stage 1（三路严格文件互斥并行 · Hydrogen 子任务）

> **并发纪律**：Track 1A、Track 1B、Track 1C **零文件重叠**，严禁修改 Stage 0 契约文件或跨组修改他人文件；各自完成后运行自身单测 + `npm run check:purity`。

#### Track 1A：纯领域黑匣子内核 + 免疫爆改检测与反事实精度升级
- **独占文件**：
  - `src/domain/flight-recorder.ts`（新建）
  - `src/domain/immune-shadow-evaluator.ts`
  - `src/domain/immune-trace.ts`
  - `src/domain/index.ts`（补齐 `flight-recorder.js` 导出）
  - `tests/domain/flight-recorder.test.ts`（新建）
  - `tests/domain/immune-shadow-evaluator.test.ts`（增补用例）
  - `tests/domain/immune-trace.test.ts`（若存在则增补；不存在则新建）
- **禁止修改**：`src/domain/types.ts`、`src/ports/**`、`src/adapters/**`、`src/app/**`、`macos/**`。
- **核心需求**：
  1. **`src/domain/flight-recorder.ts`**（0-I/O 纯函数）：
     - `buildFlightAnchorLabel(kind: FlightAnchorKind, context?: { detail?: string; contextFillRatio?: number; subagentRole?: string; ruleLabel?: string }): string`：生成人话中文短标签（如 `波次开始`、`压缩前 · 上下文 82%`、`子任务合流前 · audit-core`、`毁证据熔断前`）。
     - `selectRetainedAnchorIds(records: readonly { checkpointId: string; anchorKind?: FlightAnchorKind; capturedAt: number; isSafetySnapshot?: boolean; protectedByRollback?: boolean }[], maxRegularCount?: number): ReadonlySet<string>`：默认保留上限 40 枚常规锚点，永远优先保留被引用安全快照与最近一次 `wave_start`，其余按时间从新到旧裁剪。
     - `assembleFlightTimeline(input: { cwd: string; repoRoot?: string; waveId?: string; sessionId?: string; records: readonly FlightAnchorEntry[]; limit?: number; nowMs?: number }): FlightTimelineSnapshot`：按时间倒序装配并过滤，标记 `latestRollbackAnchorId`。
     - `buildPostRollbackHandoffSummary(input: { anchor: FlightAnchorEntry; restoredFiles: readonly string[]; removedNewFiles: readonly string[]; reason?: string }): string`：生成确定性中文摘要，供 CLI 与 Swift 复用。
  2. **`src/domain/immune-shadow-evaluator.ts`**：
     - 增补 **异常扩散爆改半径（`unrelated_blast_radius`）** 识别到 `evaluateShadowEvidenceTamper`（仅在明确传入 `sessionMutatedFiles` 且单轮累计改动 ≥ 12 个跨 ≥ 4 个无交集顶层目录且零验证命令时保守触发，排除常见批量重构配置文件与锁文件，严防误报）。
     - 新增纯函数 `buildImmuneSoftBlockFeedback(input: { ruleId: GraduatableImmuneRuleId; evidence: ImmuneTraceEvidence; lastErrorExcerpt?: string; missingStacks?: readonly string[] }): { reason: string; feedbackPrompt: string }`：
       - `shadow_loop_breaker`：带客观命令、报错指纹与上次错误片段，明确指示换思路或先查因，禁止重复盲跑；
       - `shadow_unverified_stop`：列出已改技术栈与缺失校验类型，要求补跑验证后再收工；
       - `shadow_evidence_tamper`：明确指出触发的破坏证据动作并说明已自动拍黑匣子快照。
  3. **`src/domain/immune-trace.ts`**：
     - **收敛 `evaluateShadowCounterfactual`**：消除本机实测中大量落入 `inconclusive` 的问题：
       - `shadow_unverified_stop`：若后续用户发言含报错/失败/返工/没测词或下一波立即修改同一批文件/首跑验证失败 → 判 `confirmed_waste`；若后续开启不相关新任务且未回修上述文件 → 判 `self_recovered`；仅在事件流彻底断尾且无后续交互时留 `inconclusive`。
       - `shadow_subagent_unverified_claim`：若父代理随后跑验真失败或返工修改子代理文件 → `confirmed_waste`；父代理补跑验证全绿通过 → `self_recovered`。
       - `shadow_evidence_tamper` / `shadow_loop_breaker`：进一步精确识别后续重试/返工耗时与自愈分支。
     - 扩展 `summarizeImmuneTracesByRule(traces, options?: { activeModes?: ImmuneRuleModeMap; ... })`：填充每条规则的 `executionMode` 与人话 `graduationGapReason`（如 `已达转正标准`、`样本观察中（当前 4/10 次）`、`误报率偏高（5.0%）`）。
- **Track 1A 验收**：`npm run check:purity && npx vitest run tests/domain/flight-recorder.test.ts tests/domain/immune-shadow-evaluator.test.ts tests/domain/immune-trace.test.ts`。

#### Track 1B：零污染多锚点 Git 快照、锚点差量与全树安全回滚适配器
- **独占文件**：
  - `src/adapters/git-ground-truth/wave-checkpoint.ts`
  - `tests/adapters/wave-checkpoint-flight-recorder.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/ports/**`、`src/app/**`、`macos/**`。
- **核心需求**：
  1. 升级 `GitWaveCheckpointAdapter.capture(cwd, waveId, options?)`：
     - 支持写入 `anchorKind`（默认 `'wave_start'`）、`sessionId`、`label`、`factRange`、`topologySummary`；
     - 若前一枚常规锚点存在，调用零污染 `git diff-tree --numstat -r <prevTreeSha> <newTreeSha>` 计算 `diffFromPrev`（`changedFileCount` / `addedCount` / `modifiedCount` / `deletedCount` / `sampleFiles` 最多 6 个）；
     - 若 `options?.dedupeUnchangedTree` 为 `true` 且 `newTreeSha === prev.treeSha`，仍记录元数据锚点并标记 `noCodeDiff: true`，**复用既有 `treeSha` 不创建冗余 Git ref**（避免无改动的连续压缩或合流撑爆 refs）。
     - 使用 `DEFAULT_MAX_RETAINED_CHECKPOINTS = 40`（并保护被 `lastRollback` 引用的安全快照与最近 `wave_start`）。
  2. 实现 `diffFromAnchor(cwd, checkpointId, options?)`：
     - 当指定 `compareToCheckpointId` 时：直接用 `git diff-tree -r --numstat <fromTree> <toTree>` + 有界 unified diff 预览计算；
     - 默认与**当前工作区**比较时：在临时隔离 `GIT_INDEX_FILE` 下捕获当前工作区临时 treeSha（绝不碰真实 `.git/index`！），再对比 `<anchorTreeSha>` 与 `<currentTreeSha>`，自动尊重 `.gitignore`；
     - 严格有界输出：`maxFiles`（默认 30）、`maxPatchChars`（默认 12_000），超出时 `truncated: true`。
  3. 实现 `rollbackToAnchor(cwd, checkpointId, options?)`：
     - 若 `options?.filePaths` 为空/未传，通过零污染方式自动算出 `<anchorTreeSha>` 与当前工作区之间的**全部真实差异文件**（修改、新增待删、删除待恢复），严格过滤 `.gitignore` 文件；
     - 复用既有的**回滚前强制 `safety-*` 安全快照**与失败自动回退恢复机制，保证任意锚点回滚后均可一键 `undoRollback`！
  4. `listForRepo(cwd)` 返回增补字段（`anchorKind`、`sessionId`、`label`、`treeSha`、`noCodeDiff`、`factRange`、`topologySummary`、`diffFromPrev`、`safetyCheckpointId`），完全向后兼容老版本 JSON 元数据文件（缺省 `anchorKind` 视为 `'wave_start'`）。
- **Track 1B 验收**：`npx vitest run tests/adapters/wave-checkpoint-flight-recorder.test.ts`（必须在 `mkdtempSync` 临时 Git 仓库覆盖：零 `.git/index`/`HEAD`/`git log` 污染、4 类锚点录制、无改动树复用、锚点对工作区 Diff、全树锚点回滚 + 强制安全快照 + 撤销回滚、`.gitignore` 文件不被删除）。

#### Track 1C：GuardConfig 免疫开关持久化 + `<5ms` 同步 PreToolUse / Stop 软拦截管线
- **独占文件**：
  - `src/adapters/headless-steering/fs-steering-store.ts`
  - `src/app/immune-shadow-hook.ts`
  - `src/app/hooks/unified-hook-pipeline.ts`
  - `src/app/claude-hook.ts`
  - `src/app/codex-hook.ts`
  - `tests/app/immune-soft-interception.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/ports/**`、`src/adapters/git-ground-truth/**`、`src/app/daemon/**`、`src/app/live-daemon.ts`、`macos/**`。
- **核心需求**：
  1. **`fs-steering-store.ts`**：
     - 在 `~/.agentpulse/guard-config.json` 读写逻辑中新增 `immuneRuleModes`（默认全部为 `'shadow'`：`{ shadow_loop_breaker: 'shadow', shadow_unverified_stop: 'shadow', shadow_evidence_tamper: 'shadow' }`）。
     - 导出 `DEFAULT_IMMUNE_RULE_MODES`、`readImmuneRuleModesSync(options?)`（`<1ms` 同步读、容错 fail-open），并在 `persistGuardConfigFieldsSync` 中支持合并更新 `immuneRuleModes`。
  2. **`immune-shadow-hook.ts`**：
     - 在 `ImmuneShadowSessionState` 增补 `stopSoftBlockedCount?: number` 与 `lastLoopErrorExcerpt?: string`（波次正常结束后清零，新工具成功验证后清零）；
     - 扩展 `runImmuneShadowPreToolHook` 与 `runImmuneShadowStopHook` 返回值，增加 `softBlock?: ImmuneSoftBlockDecision`：
       - 读取 `readImmuneRuleModesSync`（支持单测注入 `homeDir` / `guardConfigPath`）：
       - **当规则为 `'shadow'`**：100% 保持只读影子行为（`softBlock` 为 `undefined`，写入 `category: 'immune_shadow', mode: 'shadow'`）；
       - **当 `shadow_loop_breaker === 'soft_block'`**：第 4 次连撞同一报错指纹时返回 `softBlock: { ruleId: 'shadow_loop_breaker', action: 'deny', reason, feedbackPrompt, traceId, requiresSafetyCheckpoint: false }`，落盘 `category: 'immune_active', mode: 'soft_block'`；
       - **当 `shadow_evidence_tamper === 'soft_block'`**：命中毁证据/异常爆改时返回 `softBlock: { ruleId: 'shadow_evidence_tamper', action: 'confirm', reason, feedbackPrompt, traceId, requiresSafetyCheckpoint: true }`，落盘 `category: 'immune_active', mode: 'soft_block'`；
       - **当 `shadow_unverified_stop === 'soft_block'`**：首次触发且 `(state.stopSoftBlockedCount ?? 0) === 0` 时返回 `softBlock: { ruleId: 'shadow_unverified_stop', action: 'stop_block', ... }` 并将 `stopSoftBlockedCount` 置为 `1`（**保留 `mutatedFiles` 以便追踪，但不阻塞第 2 次**）；**若 `stopSoftBlockedCount >= 1`，严格不再打回（`softBlock: undefined`）并清空状态，100% 保证无死锁**！
  3. **`unified-hook-pipeline.ts`**：
     - 在 `runUnifiedPreToolPipeline` 中，于用户显式规则（`policy` / `codeRules` / `deliveryContracts` / 高危命令）放行之后、最终返回前调用 `runImmuneShadowPreToolHook`（严格 try/catch fail-open）：
       - 若已有更严格的显式 `deny`/`confirm`，保持原裁决不降级（仍只读记影子）；
       - 若原裁决为 `allow` 且返回 `softBlock`：
         - `action === 'deny'` → 升级为 `{ decision: 'deny', reason: softBlock.feedbackPrompt, ruleId: softBlock.ruleId, ... }`；
         - `action === 'confirm'` → 升级为 `{ decision: 'confirm', reason: softBlock.reason, ... }`（弹灵动岛二次确认，1 秒可放行/拦截），并附带 `requiresSafetyCheckpoint: true` 信号供后台即时补拍锚点；
       - 避免重复执行两次 `runImmuneShadowPreToolHook`！
  4. **`claude-hook.ts` & `codex-hook.ts`**：
     - 在 `Stop` Hook 分支处理 `runImmuneShadowStopHook` 返回的 `softBlock`（`action === 'stop_block'`）：按对应宿主协议返回温和打回（Claude Code 输出 `{ decision: 'block', reason: softBlock.feedbackPrompt }`；Codex 按其 Stop Hook 规范输出阻断原因），严格保持 fail-open 与单波 1 次上限。
- **Track 1C 验收**：`npx vitest run tests/app/immune-soft-interception.test.ts tests/agy-hook.test.ts`（必须验证：默认全 `'shadow'` 零干扰、`loop_breaker` 第 4 次 `deny` 带指纹、`evidence_tamper` 转 `confirm`、`unverified_stop` 第 1 次打回 + 第 2 次强制放行无死锁、用户显式 deny 优先）。

---

### Stage 2（两路跨栈严格文件互斥并行 · Hydrogen 子任务）

> **依赖**：Track 2A 需等 Stage 1 全部绿灯后启动；Track 2B 只需 Stage 0 契约完成即可启动（与 Track 2A 零文件重叠，可并行执行）。

#### Track 2A（TS）：Daemon 多锚点埋点 + 免疫配置 IPC + CLI 诊断命令
- **独占文件**：
  - `src/app/daemon/checkpoint-tracker.ts`
  - `src/app/daemon/immune-trace-coordinator.ts`
  - `src/app/daemon/policy-ipc-handlers.ts`
  - `src/app/live-daemon.ts`
  - `src/adapters/ipc/unix-socket-server.ts`
  - `src/app/cli.ts`
  - `tests/app/m7-flight-recorder-and-immune-ipc.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/ports/**`、`src/adapters/git-ground-truth/**`、`src/adapters/headless-steering/**`、`macos/**`。
- **核心需求**：
  1. **`checkpoint-tracker.ts` & `live-daemon.ts`**：
     - 新增 `captureAnchor(input: { cwd: string; waveId: string; sessionId?: string; anchorKind: FlightAnchorKind; label: string; factRange?: FlightAnchorFactRange; topologySummary?: FlightAnchorTopologySummary; dedupeUnchangedTree?: boolean })`；
     - 埋通 4 类自动锚点（全部异步非阻塞、fail-open、单波防抖）：
       1. `wave_start`：波次首次创建时附加 `anchorKind: 'wave_start'` 与初始 `factRange`/`topologySummary`；
       2. `pre_compact`：`live-daemon.ts` 收到 `compact_start` 时立即为该 `cwd` 捕获 `pre_compact` 锚点（带当前上下文填充率标签）；
       3. `pre_subagent_merge`：子代理/Worker 由运行态转为完成态时，在合流前捕获 `pre_subagent_merge` 锚点（带子代理角色名、`dedupeUnchangedTree: true`）；
       4. `pre_immune_action`：收到 `immune_active`（或 `requiresSafetyCheckpoint`）事件/审批弹窗时立即捕获 `pre_immune_action` 锚点。
     - 在 `WaveCheckpointInfo` 投影中填充 `anchorCount`、`latestAnchorKind`、`latestAnchorLabel`（同步推送给灵动岛波次卡）。
     - 在 `WaveCheckpointTracker` 实现 `listFlightTimeline`、`diffFlightAnchor`、`rollbackToFlightAnchor`（调用 `checkpointPort.listForRepo` / `diffFromAnchor` / `rollbackToAnchor`，回滚后刷新状态并广播更新）。
  2. **`immune-trace-coordinator.ts` & `policy-ipc-handlers.ts`**：
     - `getAuditSummary` 返回的 `ImmuneAuditSummarySnapshot` 注入实时 `activeModes: readImmuneRuleModesSync()` 与每条规则的 `executionMode` / `graduationGapReason`；
     - `runtime_guardrail_config` 处理新增的 `immuneRuleModes` 字段 → 原子写入 `guard-config.json` 并广播最新 `immune_audit_summary_result`。
     - 确保 `settlePendingCounterfactuals` 将最新 `nextUserPromptText` 与后续事件完整喂入升级后的反事实评估器。
  3. **`unix-socket-server.ts`**：接入 `flight_timeline_list`、`flight_anchor_diff`、`flight_rollback_anchor` 与 `runtime_guardrail_config.immuneRuleModes` 路由。
  4. **`cli.ts`**：新增只读诊断子命令 `flight-timeline [--cwd <dir>] [--json]` 与 `immune-status [--days <n>] [--json]`。
- **Track 2A 验收**：`npm run check:purity && npm run typecheck && npx vitest run tests/app/m7-flight-recorder-and-immune-ipc.test.ts`。

#### Track 2B（Swift）：协议模型 + PulseStore 状态/动作 + 回滚后净身续跑交接引擎
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`
  - `macos/Sources/AgentPulseNotch/State/PulseStore.swift`
  - `macos/Sources/AgentPulseNotch/State/DeliveryHandoffEngine.swift`
  - `macos/Tests/AgentPulseProtocolTests/M7FlightRecorderAndImmuneStoreTests.swift`（新建）
- **禁止修改**：`src/**`、`macos/Sources/AgentPulseNotch/Views/**`。
- **核心需求**：
  1. **`ProtocolModels.swift`**：
     - 容错解码（缺失新字段均安全 fallback，不破坏旧版本协议）：`FlightAnchorKind`、`FlightAnchorFactRange`、`FlightAnchorDiffSummary`、`FlightAnchorTopologySummary`、`FlightAnchorEntry`、`FlightTimelineSnapshot`、`FlightAnchorDiffFile`、`FlightAnchorDiffResult`、`ImmuneRuleExecutionMode`（默认 `.shadow`）、`GraduatableImmuneRuleId`、`ImmuneRuleModeMapDTO`、`ImmuneRuleAuditStatsDTO`、`ImmuneAuditSummarySnapshotDTO`。
     - 在 `WaveCheckpointInfo` 增补可选字段 `anchorCount: Int?`、`latestAnchorKind: FlightAnchorKind?`、`latestAnchorLabel: String?`。
     - 增补 IPC 收发消息 case：`flightTimelineList`、`flightAnchorDiff`、`flightRollbackAnchor`、`flightTimelineResult`、`flightAnchorDiffResult`、`flightRollbackResult`、`immuneAuditSummary`、`immuneAuditSummaryResult`，并在 `runtimeGuardrailConfig` 补可选 `immuneRuleModes: [String: String]?`。
  2. **`PulseStore.swift`**：
     - 状态：`flightTimelinesByKey: [String: FlightTimelineSnapshot]`、`flightAnchorDiffsById: [String: FlightAnchorDiffResult]`、`flightBusyAnchorIds: Set<String>`、`flightLastFeedbackMessage: String?`、`immuneAuditSummary: ImmuneAuditSummarySnapshotDTO?`、`immuneRuleModes: ImmuneRuleModeMapDTO`（初始化从 `~/.agentpulse/guard-config.json` 容错读取，缺省全 `.shadow`）。
     - 动作：
       - `fetchFlightTimeline(cwd:waveId:sessionId:)`
       - `fetchFlightAnchorDiff(cwd:checkpointId:compareToCheckpointId:)`
       - `rollbackToFlightAnchor(cwd:checkpointId:waveId:reason:onCompleted:)`（支持回调拿到 `WaveCheckpointRollbackResult` 以串联复制交接包）
       - `fetchImmuneAuditSummary(sinceDays:)`
       - `setImmuneRuleMode(ruleId:mode:)`（乐观更新 UI + 写本地 `guard-config.json` + 发送 `runtime_guardrail_config` IPC）。
  3. **`DeliveryHandoffEngine.swift`**：
     - 新增 `CrossAgentHandoffBuilder.buildPostRollbackCleanRestartHandoff(projectName:cwd:anchor:restoredFiles:removedNewFiles:reason:)`：生成结构清晰、无内部术语的中文「回滚后净身新窗交接包」（含：已安全回滚到的健康锚点名称与时间、已回退/移除的污染文件清单、当前工作区处于干净基线、建议新窗口从此状态继续推进的行动说明）。
- **Track 2B 验收**：`swift test --package-path macos --filter M7FlightRecorderAndImmuneStoreTests`。

---

### Stage 3（两路 Swift UI 严格文件互斥并行 + 主控最终全量收口）

> **依赖**：Track 2B 绿灯后启动 Track 3A 与 Track 3B（两路文件完全互斥，并行期间**严禁**同时跑 `swift test` 抢 `.build` 锁，仅可 `swiftc -parse` 自查语法；由主控在收口统一运行全量构建与单测）。

#### Track 3A（macOS UI · Decision 1A）：灵动岛波次卡片内嵌黑匣子时间轴与一键回滚续跑
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Views/WaveFlightRecorderSection.swift`（新建）
  - `macos/Sources/AgentPulseNotch/Views/WaveCardView.swift`
  - `macos/Tests/AgentPulseProtocolTests/M7FlightRecorderUITests.swift`（新建）
- **禁止修改**：`Views/Settings/**`、`Models/**`、`State/**`、`src/**`。
- **核心需求**：
  1. 在 `WaveCardView` 的代码改动 / 撤销区域附近接入 `WaveFlightRecorderSection`：
     - **默认折叠**为极轻单行：`黑匣子 · N 个锚点 ▾`（附最新锚点短标签；当 `anchorCount == 0` 且无已缓存时间轴时隐藏，绝不制造噪音）；
     - 点击展开时自动触发 `store.fetchFlightTimeline(...)`（严禁包 `withAnimation` 改变外层 `ScrollView` 高度！仅做局部箭头旋转）。
  2. 展开时间轴视图（精炼暗色风格，零英文 eyebrow / 零渐变 / 零 `.blur` / 零 `.compositingGroup`）：
     - 展示 4 类锚点徽章（`波次开始` / `压缩前` / `合流前` / `熔断前`）、时间、人话标签、相对变动摘要（`改动 X 文件` 或 `无代码变动`）、事件数与拓扑简报；
     - 点选单枚锚点自动加载 `store.fetchFlightAnchorDiff(...)`，内联展示相对当前工作区的变更文件清单（新增/修改/删除 + 有界代码差异预览，零 `.textSelection(.enabled)`，提供复制按钮）；
     - 底部提供清晰双按钮（内联二次确认条，确认文案明确告知「回滚前自动拍安全快照，支持一键撤销」）：
       - **「回滚到此锚点」**（回滚后显示「撤销回滚」）；
       - **「回滚并复制净身续跑包」**（回滚成功后自动调用 `CrossAgentHandoffBuilder.buildPostRollbackCleanRestartHandoff` 复制到系统剪贴板并给出轻状态反馈）。
  3. `M7FlightRecorderUITests.swift` 覆盖：纯表示层格式化（锚点类型中文文案、摘要拼接）、空态隐藏逻辑、macOS 26 静态修饰符扫描红线。

#### Track 3B（macOS UI · Decision 2A + 3A）：安全拦截页「运行时免疫演练与转正」区块
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Views/Settings/ImmuneGraduationSection.swift`（新建）
  - `macos/Sources/AgentPulseNotch/Views/Settings/RulesAndAuditView.swift`
  - `macos/Tests/AgentPulseProtocolTests/M7ImmuneGraduationUITests.swift`（新建）
- **禁止修改**：`Views/WaveCardView.swift`、`SettingsComponents.swift`、`Models/**`、`State/**`、`src/**`。
- **核心需求**：
  1. 在「安全拦截 → Vigil 前置拦截」（`RulesAndAuditView.swift`）的「内置安全护栏」下方嵌入 `ImmuneGraduationSection`（**零新增顶层 Tab、零新增子 Tab**），使用 `VigilCollapsibleSection`（标题 `运行时免疫护栏`，右侧动态摘要如 `3 项影子观察` 或 `1 项软拦截 · 2 项影子`，默认收起还是展开：有已开启软拦截或达转正标准时默认展开，否则默认折叠为安静单行，保持极低信息噪音！）。
  2. 3 条规则严格使用人话标题与 15 字内副句（细节入 `.help` / `tooltip`，严禁暴露 `shadow_*` ID）：
     - **死循环自动止血**：「同命令同报错第 4 次连撞时软拦截换思路」
     - **改码零验真温和打回**：「改源码未跑校验直接交卷时打回 1 次」
     - **毁证据 / 失控爆改熔断**：「删单测、绕门禁或异常爆改前先拍快照确认」
  3. 每行组成（极简两层，零文字风暴）：
     - 左侧：标题 + 短描述（带 `.help` 详细机制） + 单行紧凑影子成绩单（`近 30 天命中 X 次 · 精准度 Y% · 误报 Z%`，未满 10 次时显示 `观察中 · 命中 X/10 次`）+ 克制状态微标（`已达标` / `提前试用`）；
     - 右侧：暗色两态分段切换 **`影子观察` | `软拦截`**（复用 `VigilSegmentedPicker` 等现有暗色组件，严禁亮色原生 `Menu`）；
     - 当样本不足 10 次且用户切到「软拦截」时，直接生效并在行尾附极轻单行提示 `样本不足 10 次，当前为提前试用，可随时切回影子`（绝不阻挡点击！）；切回 `影子观察` 1 秒即时生效。
  4. `M7ImmuneGraduationUITests.swift` 覆盖：成绩单文案与状态标签纯函数、提前试用提示判定、3 条规则默认 `影子观察` 契约、macOS 26 静态红线扫描（零 `.blur` / `.compositingGroup` / `LazyVStack` / `LinearGradient` / 外层 `withAnimation`）。

---

### Stage 3 最终收口与全量验收（主控 Agent 独占执行）

全部并行轨道完成后，主控统一执行以下门禁与实机部署，**全部 100% 绿灯后**勾选更新 [docs/ROADMAP.md](file:///Users/qianyuchen/work/agentBuild/docs/ROADMAP.md) 的 Milestone 7（C1 / C2 / C3）并向用户交付：

1. **TS 架构与质量门禁**：
   ```bash
   npm run check:purity
   npm run typecheck
   npm run build
   npx vitest run
   npm run eval:golden
   ```
2. **macOS 编译与全量单测**：
   ```bash
   swift build --package-path macos
   swift test --package-path macos
   ```
3. **本机实机重启与联调体检**：
   - 重启本地 `com.agentpulse.daemon` 载入最新 TS 构建产物；
   - 执行 `cd macos && mcak dev`（固定开发证书重签断言无 `cdhash` + `SIGTERM` 优雅重启 `Vigil.app`）；
   - 运行新 CLI 诊断命令 `node dist/app/cli.js immune-status --json` 与 `node dist/app/cli.js flight-timeline --json` 抽检实机链路畅通；
   - 更新 `docs/ROADMAP.md` 标记 Milestone 7（C1 / C2 / C3）完成；
   - **严禁执行 `git commit` 或 `git push`**。
