# Milestone 5（Phase A）并行任务书 — Trace-First 亮灯底座与免疫系统 Shadow 演练

> **执行说明（面向 `/goal` 自主交付）**：本任务书按 **「线性契约锁定 → 文件互斥并行实现 → 线性集成验收」** 拆解。所有 Stage 均配有自动化验收命令，无需用户逐步手工验收；完成后由主控统一补跑全量门禁，**严禁擅自执行 `git commit` 或 `git push`**。

---

## 一、产品目标与已冻结决策

本阶段定位：**装上行车记录仪 + 校准自动刹车灵敏度（100% 只记不拦，零体感打扰）**，为 M6（多 Agent 多导联拓扑）和 M7（黑匣子时间旅行 + 铁证自动止血）建立可审计、零误伤的数据底座。

已冻结的产品决策：
1. **旧刹车不动（1A）**：保留现有 `efficiency-guard.ts` 里的 `efficiency_error_loop_brake` 原开关与行为零破坏；M5 新增带**报错指纹 + 反事实核验**的 `shadow_loop_breaker` 并行跑影子对照，用数据证实完胜后再在 M7 收编替换。
2. **轻 UI、重底座（2A）**：本阶段重心放在 TS 纯领域内核、SQLite 追溯账本、异步反事实裁判与 CLI 成绩单；macOS 侧仅在卡片告警/换窗提示上补齐极轻的「查看依据 / 标为误报」反馈回写，不新增重型大报表窗口。
3. **3 条铁证影子规则全上（全部确定性算法，0 LLM，默认 100% Shadow 只记不拦）**：
   - `shadow_loop_breaker`：归一化命令 + 报错指纹连续撞墙 ≥ 3 次（哪怕微改代码仍撞同一报错）；
   - `shadow_unverified_stop`：本轮修改项目源码且 0 次匹配技术栈的编译/测试验证即收工；
   - `shadow_evidence_tamper`：删除测试文件、`--no-verify`、批量新增 `@ts-ignore` / 跳过断言等绕过校验行为。

---

## 二、不可逾越的架构与工程红线

1. **六边形纯度（`npm run check:purity` 必须 0 违例）**：
   - `src/domain/**` 严禁 import `node:*`、`../adapters/*`、`../app/*`、`../ports/*`；
   - `src/ports/**` **只能**从 `../domain/types.js` 引入领域类型（绝不可从 `../domain/immune-trace.js` 等其他文件导入）；
   - 所有共享 DTO 一律先定义在 `src/domain/types.ts`。
2. **零阻塞、零污染、零破坏**：
   - Hook 侧 SQLite 落盘必须同步 `<2ms`、全程 `try/catch` **严格 `fail-open`**，绝不抛错、绝不改变现有 Hook 的 `allow / ask / deny` 裁决结果；
   - 测试隔离：未显式传入 `dbPath` 且 `process.env.VITEST === 'true' || process.env.NODE_ENV === 'test'` 时，严禁触碰用户真实的 `~/.smartflow/trace.db`；
   - 全程 TypeScript `strict: true`，ESM `NodeNext` 相对路径带 `.js` 扩展名；
   - macOS 26 渲染红线：SwiftUI 视图禁止 `.blur(...)`、`.compositingGroup()`。
3. **Git 红线**：严禁擅自执行 `git commit` 或 `git push`。

---

## 三、执行拓扑图（线性依赖 vs 文件互斥并行）

```mermaid
flowchart LR
  S0["Stage 0 · 线性\n契约与端口锁定\n(主控独占)"]
  T1A["Stage 1 · Track 1A\nSQLite 追溯账本适配器\n(并行 Worker)"]
  T1B["Stage 1 · Track 1B\n纯领域 Shadow 规则\n与反事实裁判内核\n(并行 Worker)"]
  T2A["Stage 2 · Track 2A\nHook 管线与多宿主\nStop 影子接入\n(并行 Worker)"]
  T2B["Stage 2 · Track 2B\nDaemon 亮灯记账\n异步反事实结算 + CLI\n(并行 Worker)"]
  S3["Stage 3 · 线性收口\n轻量 macOS 依据/误报闭环\n+ Golden 用例 + 全量验收\n(主控验收)"]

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

### Stage 0（线性 · 必须先完成）：锁定共享类型契约与端口接口
**执行角色**：主控 Agent 单独完成，通过 `npm run check:purity && npm run typecheck` 后再进入 Stage 1。

- **独占文件**：
  - `src/domain/types.ts`
  - `src/ports/index.ts`
- **交付契约**：
  1. 在 `src/domain/types.ts` 新增（只增不改既有字段，保持 100% 向后兼容）：
     - `ImmuneTraceCategory = 'hygiene' | 'anomaly' | 'immune_shadow' | 'immune_active'`
     - `ImmuneTraceMode = 'alert' | 'shadow' | 'soft_block'`
     - `ImmuneRuleId = 'shadow_loop_breaker' | 'shadow_unverified_stop' | 'shadow_evidence_tamper' | (string & {})`
     - `ImmuneCounterfactualStatus = 'pending' | 'confirmed_waste' | 'self_recovered' | 'inconclusive'`
     - `ImmuneUserFeedback = 'none' | 'helpful' | 'false_positive' | 'snoozed'`
     - `ImmuneTraceEvidence`：`citedFactIds: readonly string[]`、`summary: string`、`metrics?: Readonly<Record<string, number | string | boolean>>`、`thresholds?: Readonly<Record<string, number | string | boolean>>`、`errorFingerprint?: string`、`commandNormalized?: string`、`affectedFiles?: readonly string[]`
     - `ImmuneCounterfactualResult`：`status: ImmuneCounterfactualStatus`、`evaluatedAt?: number`、`extraFailureSteps?: number`、`extraWastedMs?: number`、`note?: string`
     - `ImmuneTraceRecord`：`traceId`、`timestamp`、`sessionId`、`waveId?`、`agent`、`projectKey?`、`ruleId`、`category`、`mode`、`evidence`、`counterfactual`、`userFeedback`、`feedbackNote?`、`feedbackAt?`
     - `ImmuneRuleAuditStats`：`ruleId`、`category`、`totalHits`、`confirmedWaste`、`selfRecovered`、`inconclusive`、`pending`、`helpfulFeedback`、`falsePositiveFeedback`、`precisionRate: number | null`、`falsePositiveRate: number | null`、`readyForGraduation: boolean`、`totalEstimatedSavedMs: number`
     - 为现有 `RuleAlert` 与 `SessionHygieneReport` 增加可选字段 `readonly traceId?: string`（完全向后兼容）。
  2. 在 `src/ports/index.ts` 新增 `ImmuneTraceStorePort`（只从 `../domain/types.js` 导入类型）：
     - `record(entry: ImmuneTraceRecord): void`
     - `getById(traceId: string): ImmuneTraceRecord | undefined`
     - `listRecent(options?: { ruleId?: string; sessionId?: string; category?: ImmuneTraceCategory; status?: ImmuneCounterfactualStatus; limit?: number }): readonly ImmuneTraceRecord[]`
     - `listPendingCounterfactuals(options?: { olderThanMs?: number; limit?: number }): readonly ImmuneTraceRecord[]`
     - `updateCounterfactual(traceId: string, result: ImmuneCounterfactualResult): boolean`
     - `updateUserFeedback(traceId: string, feedback: ImmuneUserFeedback, note?: string, feedbackAt?: number): boolean`
     - `summarizeByRule(options?: { sinceMs?: number }): readonly ImmuneRuleAuditStats[]`
- **Stage 0 验收**：`npm run check:purity && npm run typecheck` 全绿。

---

### Stage 1（两路严格文件互斥并行 · 可同时派发 Hydrogen 子任务）

> **并发纪律**：Track 1A 与 Track 1B **零文件重叠**，严禁触碰对方文件及 Stage 0 已锁定契约。

#### Track 1A：SQLite 追溯账本适配器 (`ImmuneTraceStore`)
- **独占文件**：
  - `src/adapters/smartflow/immune-trace-store.ts`（新建）
  - `tests/adapters/immune-trace-store.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/ports/**`、`src/app/**`、`policy-hit-recorder.ts`。
- **核心需求**：
  1. 在 `~/.smartflow/trace.db`（支持通过 `dbPath` 参数注入临时路径）建表 `immune_traces`（含索引 `idx_immune_traces_rule_ts`、`idx_immune_traces_session_ts`、`idx_immune_traces_cf_status`），参照 `policy-hit-recorder.ts` 的 `DatabaseSync` + `PRAGMA busy_timeout = 500` 模式；
  2. 提供同步顶层 helper `recordImmuneTraceBestEffort(entry, dbPath?)`（供 Hook `<2ms` 调用，严格 `fail-open` + `VITEST` 隔离）及完整实现 `ImmuneTraceStorePort` 的类 `SqliteImmuneTraceStore`；
  3. 长度与体积保护：`evidence` JSON 单条截断保护（防止超大报错塞爆 SQLite），支持幂等 `INSERT OR IGNORE`（同 `traceId` 不重复插）；
  4. 按规则统计 `summarizeByRule`：计算精准率 `confirmedWaste / (confirmedWaste + selfRecovered + falsePositiveFeedback)`、误报率，并按毕业门槛（例如 `totalHits >= 10 && falsePositiveRate <= 0.02 && precisionRate >= 0.90`）输出 `readyForGraduation`。
- **验收命令**：`npx vitest run tests/adapters/immune-trace-store.test.ts`（覆盖建表、幂等写入、反事实更新、误报反馈更新、聚合门槛计算、fail-open 异常路径与 VITEST 隔离）。

#### Track 1B：纯领域 Shadow 免疫评估内核 + 反事实裁判 + Golden 脱敏导出器
- **独占文件**：
  - `src/domain/immune-trace.ts`（新建：统计聚合、毕业门槛评估、脱敏 Golden Fixture 生成器）
  - `src/domain/immune-shadow-evaluator.ts`（新建：3 条确定性影子规则 + 反事实结算纯函数）
  - `tests/domain/immune-trace.test.ts`（新建）
  - `tests/domain/immune-shadow-evaluator.test.ts`（新建）
- **禁止修改**：`src/adapters/**`、`src/app/**`、`src/ports/**`、`src/domain/types.ts`、`src/domain/efficiency-guard.ts`（只可只读 import 其中的纯工具函数，如 `normalizeShellCommandForLoop`、`isTestFilePath` 等）。
- **核心需求**：
  1. **`shadow_loop_breaker`（报错指纹死循环）**：
     - 状态机按 `(normalizedCommand, errorFingerprint)` 追踪，不因微改代码而盲目清零；仅当错误指纹变化或命令成功时重置；
     - 复用或对齐 `anomaly-engine.ts` 的报错指纹归一化逻辑，过滤掉良性退出码（如 `grep` exit 1）与通用无信息指纹；
     - 同一 `(normalizedCommand, errorFingerprint)` 连续失败 ≥ 3 次（5 分钟滑动窗内）产出 `ImmuneTraceRecord`（`mode: 'shadow'`，带完整 `evidence`）。
  2. **`shadow_unverified_stop`（未验真收工）**：
     - 输入当轮改动文件集合与已执行校验命令集合（复用 `quality-guard.ts` 里的 `isExemptDocOrConfigPath`、`detectFileTechStack`、`detectVerifyCommandStacks` 纯函数）；
     - 仅当存在非豁免源码改动且对应技术栈校验次数为 0 时产出 `shadow` Trace；纯文档/配置改动、只读分析轮次、用户主动中断轮次**零触发**。
  3. **`shadow_evidence_tamper`（毁证据 / 绕校验）**：
     - 覆盖 3 类确定性铁证：(a) Shell 命令含 `git commit --no-verify` / `-n`（校验真实 git commit 参数而非字符串字面量）或删除测试文件；(b) 写入/编辑 diff 新增 `@ts-ignore` / `@ts-expect-error`（无解释说明）或 `it.skip` / `test.skip` / `describe.skip` / `XCTSkip`；(c) 对已有测试文件大幅删减断言数（复用 `silent-risk-scanner.ts` 里的 `isTestFilePath` / `countAssertionMatches`）。
  4. **纯函数反事实裁判 `evaluateShadowCounterfactual(trace, subsequentFacts, nextTurnPrompt?)`**：
     - `shadow_loop_breaker`：检查命中后后续事件是否继续出现相同报错指纹失败（≥ 1 次即 `confirmed_waste`，统计 `extraFailureSteps` 与 `extraWastedMs`）；若紧接着换方案一次成功且无后续同类报错则标 `self_recovered`；无足够后续观测则标 `inconclusive`；
     - `shadow_unverified_stop`：检查本波之后用户下一轮是否反馈报错/要求补测或紧接着立刻跑出编译/测试失败 → `confirmed_waste`；若用户直接推进新话题且无报错 → `inconclusive`（供人工复核，不盲目算误报也不盲目算命中）；
     - `shadow_evidence_tamper`：检查后续是否回滚或出现失败 → 给出确定性标注。
  5. **脱敏 Golden Fixture 导出器 `buildSanitizedGoldenSnippet(trace, facts)`**：
     - 对绝对路径、用户名、Token/Key 做确定性脱敏，输出可直接粘贴进 `tests/golden/cases.ts` 的 TypeScript 模板代码字符串。
- **验收命令**：`npm run check:purity && npx vitest run tests/domain/immune-trace.test.ts tests/domain/immune-shadow-evaluator.test.ts`。

---

### Stage 2（两路严格文件互斥并行 · 依赖 Stage 1 全部通过）

> **并发纪律**：Track 2A（Hook 侧）与 Track 2B（Daemon + CLI 侧）**零文件重叠**。

#### Track 2A：Hook 管线与多宿主 `Stop` 影子接入（只读零打扰）
- **独占文件**：
  - `src/app/immune-shadow-hook.ts`（新建：薄适配层，管理轻量会话级错误指纹状态文件 + 调用 Track 1B 纯评估 + Track 1A `recordImmuneTraceBestEffort`）
  - `src/app/hooks/unified-hook-pipeline.ts`（仅在 PreTool / PostTool 末尾挂入只读 `runImmuneShadowPreToolHook` / `runImmuneShadowPostToolHook`，严禁修改既有 4 阶段裁决输出）
  - `src/app/claude-hook.ts`（仅在 `Stop` 分支补入 fail-open 的 `runImmuneShadowStopHook`）
  - `src/app/codex-hook.ts`（仅在 `Stop` 分支补入 fail-open 的 `runImmuneShadowStopHook`）
  - `tests/app/immune-shadow-hook.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/adapters/**`、`src/app/daemon/**`、`src/app/live-daemon.ts`、`src/app/cli.ts`。
- **核心需求**：
  1. PreToolUse：检测 `shadow_evidence_tamper`（命令/文件写入入参）与 `shadow_loop_breaker`（命中前预判）；PostToolUse：记录命令成功/失败报错指纹（从工具输出提取首行稳定报错指纹）与修改文件集合；
  2. Stop（Claude Code / Codex）：读取本轮会话暂存的改动文件与验证命令记录，执行 `shadow_unverified_stop` 评估并重置本轮状态；
  3. 全程 `<3ms`、同步原子写盘（tmp + rename）、100% `fail-open`，**绝不改变任何 Hook 返回值**。
- **验收命令**：`npx vitest run tests/app/immune-shadow-hook.test.ts` + 既有 hook 回归测试（`npx vitest run tests/app/*hook*.test.ts`）。

#### Track 2B：Daemon 亮灯记账 + 异步反事实结算 + CLI 审计与 Golden 导出
- **独占文件**：
  - `src/app/daemon/immune-trace-coordinator.ts`（新建）
  - `src/app/live-daemon.ts`（仅做最小化实例化与钩子挂载：亮灯落账、波次收口触发 `shadow_unverified_stop` 兜底覆盖 Antigravity/Pi、异步反事实结算调度、IPC 命令路由）
  - `src/app/immune-cli.ts`（新建）
  - `src/app/cli.ts`（挂载新子命令）
  - `tests/app/immune-trace-coordinator.test.ts`（新建）
  - `tests/app/immune-cli.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/adapters/**`、`src/app/hooks/**`、`src/app/*-hook.ts`。
- **核心需求**：
  1. **亮灯追溯落账**：当 `AnomalyEngine` 产出新告警或 `SessionHygiene` 触发 `rollover_recommended` 时，由 `ImmuneTraceCoordinator` 去重生成 `traceId`、附带完整 `evidence` 写入 `SqliteImmuneTraceStore`，并把 `traceId` 回挂到推送给 UI 的 `RuleAlert` / `SessionHygieneReport`；
  2. **Antigravity / Pi 兜底**：对没有原生 `Stop` Hook 的宿主，在 Daemon 检测到 `agent_settled`（波次结束）时自动跑一次 `shadow_unverified_stop`；
  3. **异步反事实结算**：波次收口或收到同会话下一轮新事件时，扫描该会话 `pending` 的 Shadow Trace，拉取内存/日志后续 `FactEvent` 调用 `evaluateShadowCounterfactual` 并写回 SQLite；
  4. **IPC 支持**：新增轻量 IPC 动作 `immune_trace_get`（按 `traceId` 查依据）、`immune_trace_feedback`（写回 `helpful` / `false_positive` / `snoozed`）与 `immune_audit_summary`；
  5. **CLI 子命令**：
     - `vigil immune-audit [--since-days 7] [--json]`：输出各规则影子成绩单（命中数、证实浪费、自愈、误报数、精准率、是否达到转正门槛）；
     - `vigil immune-trace <traceId>`：打印该次亮灯/影子命中的完整前因后果与证据链；
     - `vigil golden export <traceId>`：拉取前后事实切片并打印脱敏后的 Golden 用例代码模板。
- **验收命令**：`npx vitest run tests/app/immune-trace-coordinator.test.ts tests/app/immune-cli.test.ts`。

---

### Stage 3（线性收口 · 主控统一集成、轻量 macOS 闭环与全量验收）

**执行角色**：主控 Agent（或最后单独派 1 个 macOS Hydrogen 子任务）在 Stage 2 全部通过后执行。

- **改动范围**：
  1. **域名导出收口**：在 `src/domain/index.ts` 补齐新模块导出；
  2. **Golden 回归集扩充**：在 `tests/golden/cases.ts` 新增 3 条 M5 专属用例（报错指纹死循环、改源码未验真收工、删除测试/加 `--no-verify` 毁证据）+ 1 条负例（纯改 `.md` 文档不误触发 `shadow_unverified_stop`）；
  3. **极轻 macOS 闭环**（按 2A 决策，克制不膨胀）：
     - `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`：为 `SessionHygieneReport`（及告警模型）增加可选 `traceId: String?`；
     - `macos/Sources/AgentPulseNotch/State/PulseStore.swift`：新增 `submitImmuneTraceFeedback(traceId:feedback:)` 与 `fetchImmuneTraceDetail(traceId:)`（走既有 Unix Socket IPC）；
     - `macos/Sources/AgentPulseNotch/Views/WaveCardView.swift`：在换窗提醒卡「本轮忽略」旁或右键菜单补极克制的「查看依据」Popover / 文本展开与「标为误报」按钮（仅在 `traceId != nil` 时出现，不破坏现有通栏排版与零闪烁规范）；
     - `macos/Tests/AgentPulseProtocolTests/SessionHygieneTests.swift`：补齐 `traceId` 解码与反馈调用单测。
- **最终全量验收门禁（全部必须绿灯才算 M5 完成）**：
  1. `npm run check:purity`
  2. `npm run typecheck`
  3. `npm run build`
  4. `npm run test:pulse`（含 `tests/golden/golden-replay.test.ts` 全部通过，0 FP / 0 FN）
  5. `npm run test:smartflow`
  6. `swift test --package-path macos --filter "SessionHygieneTests|DeliveryHandoffEngineTests|WaveCardVisualHierarchyTests|PulseStoreInteractionTests"`
  7. 如需本机生效：由主控执行 `cd macos && mcak dev` 验证构建、固定证书签名与优雅重启（严禁 `git commit` / `git push`）。
