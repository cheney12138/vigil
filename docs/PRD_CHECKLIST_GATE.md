# 清单完备性闸门（Checklist Completion Gate）产品需求文档（PRD）

> **对应路线图**：[ROADMAP.md](./ROADMAP.md) 第七章「清单完备性闸门」  
> **状态**：已确认并落地（采用推荐方案：默认 `shadow`、单波 `Stop` 上限 1 次、跨 Turn 新清单保留旧漏项温和提示）  
> **核心定位**：0-Token 确定性防漏任务与插话打断自动打回闭环，遵循 Vigil **六边形架构** 与 **Trace-First 三阶信任阶梯**。

---

## 一、背景与痛点诊断

### 1.1 真实事故场景
在长周期多步骤开发任务中（例如拆出 7 项子任务），极易发生四类“假完工”事故，导致上线漏改：
1. **中途插话导致清单蒸发**：Agent 声明 7 步清单并做到第 4 步，用户中途插话纠偏（如“先改下某处”或“顺便修个报错”），开启新 Turn；Agent 解决完插话后未再调用清单工具，直接汇报“全部完成”，剩余 3 步被静默遗忘。
2. **清单悄悄缩水 / 删条目**：Agent 后续更新清单时只提交 6 项（漏掉原第 7 项），或在 Claude Code 中调用 `TaskUpdate(status="deleted")` 删除未完成任务，从表面看变成 `6/6 已完成`。
3. **模型擅自 `skipped` 未经人工确认**：Agent 把难啃或遗漏的步骤标成 `skipped` 就收工，但用户并未同意跳过。
4. **仅有事后温和黄灯，缺少实时打回**：对于支持原生 `Stop` 钩子的宿主，未能趁模型上下文尚热时把精确漏项喂回去补齐；对于无原生 `Stop` 钩子的宿主，当前仅标为普通 `watch` 黄灯，极易淹没在常规提醒中。

### 1.2 现有代码底座与精确缺口
基于当前代码盘点，Vigil 已有良好基础，但存在 4 个结构性缺口：
- **缺口 1（按 Turn 覆盖，无跨 Turn 高水位账本）**：`src/domain/episode-projector.ts` 按 `turnIndex` 覆写 `turnPlanSteps`，`src/domain/work-wave.ts` 的 `pickPlanSteps` 仅取当前主 Turn 的最后一次快照——中途插话开新 Turn 或清单删条目时，历史未完成条目立刻丢失。
- **缺口 2（无每项显式确认态 & 人工豁免闭环）**：`PlanStepItem` 仅有 `title` / `status`，`claude-code/parser.ts` 遇到 `TaskUpdate(deleted)` 直接 `tasksMap.delete(taskId)` 抹除记录；UI 无法区分「模型擅自跳过」与「用户已确认豁免」，也没有单项/整波豁免入口。
- **缺口 3（`Stop` Hook 无清单上下文）**：`src/app/immune-shadow-hook.ts` 当前 `guard-state` 只记录 `loopState`、`mutatedFiles`、`verifyCommands`，`claude-hook.ts` / `codex-hook.ts` 与 `extensions/pi/agent-pulse-beacon.ts` 在停机时完全看不到清单状态。
- **缺口 4（交付告警分级不足）**：`hasIncompletePlanSteps` 仅触发 `watch` 黄灯，缺少强标红、被移除条目显式标注、一键「豁免结案」以及与 `immune_traces` 账本/设置页规则开关的打通。

---

## 二、产品目标与非目标

### 目标（Must Have）
1. **跨 Turn 高水位账本（0-Token 确定性）**：在同一任务波次/未结案生命周期内，跨 Turn 持久化追踪所有声明过的清单项，精准识别 `pending` / `in_progress` / `failed`、未经人工确认的 `skipped`，以及**被后续更新丢弃、被删除或因插话打断而缺失的历史条目（`dropped`）**。
2. **每项显式结案机制**：每条任务必须收敛至 `done` 或经用户显式勾选 `waived`（人工豁免/确认跳过），否则视为未结案。
3. **多宿主分层拦截与告警闭环**：
   - **Claude Code / Codex / Pi（含 ExternalTask/Multica 无头任务）**：命中未结案清单且处于 `soft_block` 模式时自动打回（严格限流防死循环），向模型回传精准缺失与蒸发条目清单。
   - **Antigravity / Copilot / DSH / WorkBuddy（无原生 `Stop` 拦截）**：在灵动岛交付回执与完成微展条**强标红告警**，提供一键「复制漏项追问」与「人工豁免结案」。
4. **Trace-First 与零误报底线**：
   - 全量落盘 `immune_traces`（新增规则 ID：`shadow_checklist_incomplete`），支持反事实自动回填、证据链回查、标为误报与设置页独立「仅记录 / 开启拦截」开关；
   - 具备**标题微调防误报**、**已完成条目精简防误报**、**用户主动中止不打回**与**空清单静默（vacuously true）**护栏。

### 明确非目标（Out of Scope）
- 不做 0-Token 之外的 LLM 语义拆解（不解析纯自然语言对话里的“1. 2. 3.”作为硬清单，仅消费结构化清单工具调用，避免高误报噪音）；
- 不把灵动岛做成重型待办看板（不提供在灵动岛新建/编辑/拖拽排序任务的功能，仅提供状态审计、单项豁免、整波豁免与复制追问）；
- 不在无 `Stop` 钩子的宿主（如 Antigravity）里做脆弱的 GUI 模拟按键自动发消息。

---

## 三、核心领域机制设计（纯领域层 · 0 Node I/O）

### 3.1 高水位任务清单账本（`ChecklistLedger`）

新增纯领域模块 `src/domain/checklist-ledger.ts`，维护每个会话当前活跃任务波次的**单调高水位清单账本**：

```mermaid
flowchart TD
  A["收到 PlanUpdatedFact / Hook 清单事件\n(update_steps · TodoWrite · TaskCreate/Update · update_plan · manage_todo_list)"] --> B{"当前账本是否已全部结案?"}
  B -- "是（全 done / waived）" --> C["开启全新账本周期\n归档上一轮已结案记录"]
  B -- "否（仍有未结案项）" --> D["逐项匹配合并到现有高水位账本"]
  D --> E{"匹配优先级"}
  E --> E1["1. 宿主稳定 taskId 精确匹配\n(Claude TaskCreate/Update 等)"]
  E --> E2["2. 归一化标题精确匹配\n(去序号前缀/空白/大小写)"]
  E --> E3["3. 确定性相似度匹配\n(Token/Bigram Jaccard ≥ 0.65 或包含关系)"]
  E --> E4["未命中旧项的处理"]
  E4 --> F{"旧项此前是否已 done / waived?"}
  F -- "是" --> G["保持已结案（模型精简已完成项，不误报）"]
  F -- "否" --> H["标记为 rawStatus = 'dropped'\n记录 droppedReason"]
```

#### 单条任务数据模型（`ChecklistLedgerItem`）
| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `itemId` | `string` | 确定性稳定 ID：有宿主 ID 时为 `task:<hostTaskId>`；否则为首次归一化标题派生哈希 `norm:<hash8>` |
| `title` | `string` | 最新展示标题（若发生标题微调，更新为最新标题） |
| `rawStatus` | `'pending' \| 'in_progress' \| 'done' \| 'skipped' \| 'failed' \| 'dropped'` | 宿主/模型观测态；`dropped` 表示曾声明未完成但在后续更新中消失或被删除 |
| `confirmation` | `'unconfirmed' \| 'confirmed_done' \| 'waived'` | 显式确认标志；仅 `rawStatus === 'done'` 或 `confirmation !== 'unconfirmed'` 视为结案 |
| `droppedReason` | `'removed_in_update' \| 'task_deleted' \| 'missing_in_followup_turn' \| 'replaced_by_new_plan'` | 蒸发原因分类，用于生成更准确的模型回传提示与 UI 说明 |
| `sourceTool` | `string` | 来源工具名（`update_steps` / `TodoWrite` / `TaskUpdate` / `update_plan` 等） |
| `firstSeenTurnIndex` / `lastSeenTurnIndex` | `number` | 首次声明与最近出现的 Turn 序号，识别跨 Turn 遗漏 |
| `waivedAt` / `waivedNote` | `number?` / `string?` | 人工豁免时间与备注 |

#### 结案判定与四大防误报护栏
- **单项结案公式**：`isResolved = (rawStatus === 'done') || (confirmation === 'waived') || (confirmation === 'confirmed_done')`
- **整波结案公式**：账本为空（从未声明清单）直接放行；账本非空时，所有条目满足 `isResolved === true` 才算结案。
- **防误报护栏**：
  1. **已完成条目精简不误报**：某步已标 `done`，模型后续为了列表整洁删掉它 → 仍保持已结案，绝不判 `dropped`。
  2. **标题微调不误报**：模型把“修复登录 bug”改成“修复登录超时 bug”并标 `done` → 经归一化 + 相似度/包含匹配关联到原条目，平滑转为 `done`。
  3. **用户主动中止不打回**：`isUserAborted === true`（`Esc` / `Ctrl+C` / `stopAttribution === 'user_aborted'`）时不触发 `Stop` 打回，也不标红误怪模型，仅展示温和未完提示与豁免入口。
  4. **单轮纯替换（换题重开）友好措辞**：若用户发新 prompt 后模型提交了全新且与旧清单 0 重合的 ≥2 项清单，旧未完项标记为 `droppedReason: 'replaced_by_new_plan'`——提示语明确询问“是已取消/被新任务替代，还是因插话遗漏”，而非武断指责偷懒。
  5. **自动过期清理**：同一会话空闲超过 `4 小时`（沿用 `SHADOW_LEDGER_TTL_MS`）或 `SessionStart` / 会话切换时自动清空过期账本，避免陈年任务污染新对话。

#### 适配器补强点（保留完整 Layer 1 事实）
- `src/adapters/claude-code/parser.ts` & `workbuddy/parser.ts`：`TaskCreate` / `TaskUpdate` 在 `PlanUpdatedFact` 中透传可选 `taskId` 与 `deletedTaskIds`（不再静默 `delete` 丢弃证据），并保留 `PlanStepItem` 100% 向后兼容；
- `src/adapters/antigravity/parser.ts`、`codex/parser.ts`、`copilot/parser.ts`、`dsh/parser.ts`、`pi-jsonl/parser.ts`：补充 `sourceTool` 字段标注，其余零破坏。

---

## 四、跨宿主执行矩阵与双通道状态同步

### 4.1 宿主能力矩阵（诚实透明）

| 宿主 | 清单来源工具 | 清单采集路径 | Stop 拦截形态 | 行为说明 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | `TodoWrite`、`TaskCreate`、`TaskUpdate` | `claude-hook.ts` `PostToolUse` (`*`) 同步写 `guard-state` + Daemon 镜像兜底 | **原生同步 `stop_block`** | 返回 `{ decision: 'block', reason }`，附带精确漏项/蒸发列表与原标题 |
| **Codex CLI / App** | `update_plan` | `codex-hook.ts` `PostToolUse` + Daemon 实时同步 JSONL 解析结果到 `guard-state` | **原生同步 `stop_block`** | 返回 `{ decision: 'block', reason }`；即使某版本 Codex 不对 `update_plan` 触发 `PostToolUse`，Daemon 镜像仍保证 `<1ms` 读取最新账本 |
| **Pi（含 Multica / ExternalTask 无头任务）** | Vigil 内置 `update_steps` | `extensions/pi/agent-pulse-beacon.ts` 进程内直接更新高水位账本 + 同步落盘 `guard-state` | **扩展层自动续跑回灌** | 在 `agent_end`（非 `aborted`）校验账本；命中且处于 `soft_block` 时通过 `pi.sendMessage` 触发续跑追问（若宿主运行态无自动触发新 Turn 能力，则降级 `ctx.ui.notify` + 灵动岛标红告警） |
| **Antigravity (AGY)** | `update_steps` | `agy-hook.ts` `PostToolUse`（matcher 补入 `update_steps`）+ `antigravity/parser.ts` 实时事实流 | **无原生 `Stop` Hook → 灵动岛强标红告警** | 波次 settle 时由 Daemon 确定性判定并写 `immune_traces`；灵动岛交付回执 + 完成微展条强标红，提供一键「复制漏项追问」与「豁免结案」 |
| **Copilot / DSH / WorkBuddy** | `manage_todo_list` / `update_plan` / `update_steps` / `TodoWrite` / `Task*` | 各自 parser 已输出 `plan_updated` → Daemon 领域层高水位账本 | **Daemon 判定 + 灵动岛强标红告警** | 同 Antigravity 完整交付告警、复制追问、人工豁免与 Trace 审计闭环 |

### 4.2 Hook 与 Daemon 双通道共享状态（零 IPC 阻塞）
`Stop` Hook 是短命同步进程（预算 `<3ms`），不能发网络/Socket 请求等待 Daemon。采用**双写单调合并 `guard-state`** 机制（沿用 `~/.agentpulse/guard-state/immune-shadow-<sha1>.json` 原子 `tmp + rename` 落盘）：
1. **Hook 写入**：`PostToolUse` 捕获清单工具调用时，调用纯领域 `applyChecklistUpdate` 合并进 `state.checklistLedger`；
2. **Daemon 镜像写入**：当 Daemon 从 JSONL/Beacon 收到 `plan_updated`，或从 macOS 收到人工豁免 IPC（`checklist_waive`）时，以单调递增的 `updatedAt` / `waivedItemIds` 并集方式同步写入同一 `guard-state` 文件；
3. **冲突保护**：合并时 `waivedItemIds` 取并集（人工豁免永不被旧快照冲掉），清单条目按较新时间戳合并。

### 4.3 防死循环与多规则协同（Deadlock-Freedom）
- **独立限流 + 零进展熔断**：
  - `shadow_checklist_incomplete` 单波自动打回次数默认上限 **1 次**（可配置，硬上限 ≤ 2 次，详见第七章待确认项）；
  - 每次打回记录当前未结案快照指纹 `lastBlockedUnresolvedHash`；若打回后模型未做任何清单推进（指纹未变）即再次停机，**立刻放行**转人工裁决，绝不陷入复读死循环。
- **与 `shadow_unverified_stop` 协同合并**：
  - 同一次 `Stop` 若同时命中「清单未结案」与「改码零验真」且均处于 `soft_block`：
    1. 各自独立落盘 `ImmuneTraceRecord`（独立统计精准率与误报率）；
    2. **合并为单条 `reason` 一次打回**（先列缺失清单项，再列缺测技术栈），避免连续来回打断模型；
    3. 单波所有 `Stop` 规则累计打回总次数硬封顶 ≤ 2 次。
- **打回提示词模板（客观、克制、可操作）**：
  ```text
  [Vigil 清单完备性闸门 · shadow_checklist_incomplete] 本波已声明 7 项任务，目前仅结案 5 项，仍有 2 项未结案：
  - [未完成] 补齐 macOS 协议单测
  - [已从清单移除] 更新 CHANGELOG 与配置迁移（此前在 Turn 1 声明，未完成即缺失）
  请先完成上述遗漏项并更新清单状态为 done；若某项确已取消或不再适用，请在回复中明确向用户说明原因。（若确需直接结束，下次停机将自动放行交由用户确认）
  ```

---

## 五、Trace-First 审计、反事实回填与灰度转正

完全复用 M5/M7 免疫基础设施，零额外表结构变更：

1. **新增规则 ID**：`shadow_checklist_incomplete` 加入 `ImmuneRuleId`、`GraduatableImmuneRuleId`、`ImmuneRuleModeMap`、`GRADUATABLE_IMMUNE_RULE_IDS`、`unix-socket-server.ts` 的 `allowedKeys` 及 macOS `GraduatableImmuneRuleId` 枚举。
2. **证据链（`ImmuneTraceEvidence`）**：
   - `citedFactIds`：触发涉及的 `plan_updated` 事实 ID 列表；
   - `summary`：如 `声明 7 项任务仅结案 5 项（1 项未完成，1 项被移除）`；
   - `metrics`：`highWaterTotal`、`resolvedCount`、`unfinishedCount`、`failedCount`、`unconfirmedSkippedCount`、`droppedCount`、`waivedCount`、`autoBlockCount`；
   - `thresholds`：`minResolvedRatio: 1`、`maxAutoBlocksPerWave: 1`（或 2）。
3. **反事实自动核验（`evaluateShadowCounterfactual` 扩展）**：
   - 规则处于 `shadow`（仅记录）命中后，在后续 30 分钟内追踪同会话：
     - 若用户下一轮追问包含未结案项关键词或明确催促词（如“漏了/还没做完/继续做第 X 项”），或模型在后续 turn 重新补做并完成了原遗漏项 → 回填 **`confirmed_waste`**（命中真实漏项）；
     - 若用户点击「标为误报」 → 回填 `false_positive`；
     - 若用户点击「豁免结案」 → 回填 `snoozed`（人工确认无需继续，不计入有效拦截收益，也不计为工具 bug 误报）；
     - 若 30 分钟无后续相关推进且开启了全新无关任务 → 回填 `inconclusive` / `self_recovered`。
4. **毕业阈值**：沿用 `DEFAULT_IMMUNE_GRADUATION_THRESHOLDS`（`≥10` 有效样本、精准率 `≥90%`、误报率 `≤2%`），同时支持用户在设置页随时提前手动切换「仅记录 ↔ 开启拦截」。

---

## 六、协议契约与 macOS 原生 UI 交互（零顶层 Tab 膨胀）

### 6.1 领域投影与 IPC 协议扩展（100% 向后兼容）
1. **`WorkWave` 新增可选字段 `checklistAudit?: ChecklistCompletionAudit`**：
   - 包含：`highWaterTotal`、`resolvedCount`、`unresolvedCount`、`unfinishedCount`、`failedCount`、`unconfirmedSkippedCount`、`droppedCount`、`waivedCount`、`autoBlockCount`、`isGateViolated`、`items: readonly ChecklistLedgerItem[]`、`followUpPrompt?: string`、`traceId?: string`。
   - 原有 `planSteps` 字段保留，老版本客户端无感降级。
2. **新增 IPC 指令 `checklist_waive`（macOS → Daemon）**：
   - Payload：`{ sessionId: string, waveId?: string, itemIds?: string[], waiveAll?: boolean, note?: string }`
   - Daemon 动作：更新会话高水位账本对应条目为 `confirmation: 'waived'` → 同步写入 `guard-state` 文件 → 如关联 `traceId` 则同步回写 `snoozed` → 立即重新投影并广播 `workspaces` 快照（红灯秒变绿灯）。

### 6.2 macOS 灵动岛与设置页 UI 落位

1. **状态灯与健康度分级（`work-wave.ts` + `CollapsedPillView`）**：
   - 非用户中止、波次已结束且 `checklistAudit.isGateViolated === true` 时：
     - 若存在 `dropped`（被蒸发）或 `failed`，或本波为无 `Stop` 拦截宿主 / 已达自动打回上限仍未补齐 → 波次健康度提升为 **`alert`（珊瑚红灯）**；
     - 用户点击「豁免结案」或所有未结案项逐条豁免后，立刻恢复正常完成态。
2. **完成微展条（`CompletionPeekBarView`）**：
   - 命中未结案清单时直接透出珊瑚红提示：`清单漏 2 项（5/7）`（有蒸发项时写 `清单漏 2 项 · 1 项被移除`），带一键「复制追问」快捷动作，无需展开即可第一时间察觉。
3. **展开态 `WaveCardView` 交付回执条（`deliveryReceiptStrip`）**：
   - 展示清晰状态文案：例如 `清单未结案 5/7（1 项未完 · 1 项被移除）` 或 `已自动打回 1 次，仍有 1 项未完`；
   - 动作按钮收敛为最多 2 个确定性按钮：
     - **主按钮**：「复制漏项追问」（ExternalTask 无头任务态显示「写评论补漏…」），一键复制带完整缺失与被移除项列表的精准追问 Prompt；
     - **次按钮**：「豁免结案」，一键将本波剩余未结案项全部标为 `waived` 并消警；
   - 支持展开关联 `traceEvidenceDrawer` 查看判定证据与「标为误报」。
4. **清单进度区（`WavePlanStepsSection`）**：
   - 波次结束且存在未结案项时**自动展开**（有漏项不藏在折叠里）；
   - 新增三种视觉态：`已移除`（珊瑚红标签 + 原标题）、`未确认跳过`（琥珀标签）、`已豁免`（灰绿淡化）；
   - 每条未结案项右侧提供轻量化 **「豁免」** 按钮，支持逐项确认跳过（乐观 UI 更新 + IPC 持久化）。
5. **设置页「安全与防浪费拦截 → 自动护栏」（`RulesAndAuditView.swift`）**：
   - 零新增顶层 Tab；在交付防漏规则区直接复用 `ImmuneSingleRuleRow(store:ruleId: .shadowChecklistIncomplete)`；
   - 展示标题「清单完备性闸门（防漏任务打回）」、30 天命中/误报统计、「仅记录 / 开启拦截」切换与说明气泡（明确列出各宿主是自动打回还是灵动岛强告警）。

---

## 七、验收标准与回归测试计划

1. **纯领域单测（`tests/domain/checklist-ledger.test.ts`）**：
   - 覆盖：跨 Turn 插话无新清单更新保留漏项、更新清单悄悄少条目触发 `dropped`、Claude `TaskUpdate(deleted)` 触发 `dropped`、`skipped` 默认未结案、标题微调不误报、已完成条目精简不误报、空清单静默（vacuously true）、全部完成后新任务自动开启新周期、单项/整波 `waived` 即刻结案。
2. **Hook 与防死锁测试（`tests/app/checklist-completion-gate.test.ts`）**：
   - 覆盖：Claude Code / Codex `PostToolUse` + `Stop` 完整闭环、Daemon 镜像 `guard-state` 兜底（模拟 Codex 不发 `PostToolUse(update_plan)`）、Pi `update_steps` + `agent_end` 路径、与 `shadow_unverified_stop` 同次 `Stop` 合并提示、单波限流上限与零进展熔断、用户中止豁免、macOS `checklist_waive` 后 `Stop` 立刻放行。
3. **Golden 回放基因库（`tests/golden/`）**：
   - 沉淀 4+ 条真实脱敏轨迹用例锁死 0 误报与反事实判定准确性。
4. **macOS 协议与 UI 测试（`macos/Tests/AgentPulseProtocolTests/`）**：
   - 协议双向编解码容错（缺新字段兼容旧 Daemon）、`WavePlanStepsSection` 蒸发/跳过/豁免态渲染、交付回执条红灯升级与「复制漏项追问 / 豁免结案」闭环、设置页 4 条可毕业规则行渲染与持久化。
5. **工程验收门禁**：`npm run check:purity`、`npm run typecheck`、`npx vitest run`、Swift `swift test` 与 `mcak dev --no-restart` 全绿。

---

## 八、待你确认的关键决策（确认后立即开干）

请确认以下 4 个产品策略选项，括号内为推荐方案：

1. **新规则默认运行模式**：
   - **方案 A（推荐 · 严格遵守 Trace-First）**：默认 **`shadow`（仅记录）**——装上立刻生效「高水位账本 + 灵动岛强标红告警 + 复制追问 + 豁免结案 + Trace 统计」，用户可随时在设置页一键切为 `soft_block`（开启 `Stop` 自动打回），或观察 10 次零误报后由灵动岛引导转正。
   - **方案 B（更激进）**：默认直接 **`soft_block`（开启拦截）**——Claude Code / Codex / Pi 直接生效自动打回，同时设置页可随时切回 `shadow`。
2. **单波 `Stop` 自动打回次数上限**：
   - **方案 A（推荐）**：默认 **1 次**（与现有 `shadow_unverified_stop` 对齐，既能叫回漏项，又绝对不会让用户在边缘场景被连续拦 2 次烦到）。
   - **方案 B**：默认 **2 次**（若第 1 次打回后模型补了 1 项但仍漏 1 项，再打回第 2 次；若零进展则提前放行）。
3. **跨 Turn 插话换话题时，旧未结案清单的默认行为**：
   - **方案 A（推荐）**：只要旧清单未 100% 结案，**始终保留在账本中**并在新清单/收工时标出遗漏项（如果是全新 0 重合清单，提示语温和询问是“换任务放弃”还是“插话遗漏”，灵动岛一键可豁免）。
   - **方案 B**：检测到用户发新 prompt 后新清单与旧清单 0 重合时，自动将旧清单归档不报警（零打扰，但可能漏掉“用户插话做支线 → 模型建支线清单 → 忘记主线清单”的场景）。
4. **本次是否先只落地「清单完备性闸门」**（暂不动 M11 钉钉/开源 CLI，也暂不动 `/btw`）？
