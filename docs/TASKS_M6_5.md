# Milestone 6.5（Phase B+）并行任务书 — 扁平化沉淀体系 + 全盘 Skill 消融体检 + 会话换窗审计

> **执行说明（面向 `/goal` 自主交付）**：本任务书按 **「线性契约锁定 → 两轮文件互斥并行（含 TS ‖ Swift 跨栈并行）→ macOS 双视图收口与全量验收」** 拆解。所有 Stage 均配有自动化验收命令，无需用户逐步手工验收；完成后由主控统一补跑全量门禁并重启本地 Daemon 与 Vigil，**严禁擅自执行 `git commit` 或 `git push`**。

---

## 一、产品目标与已冻结决策（来自 `/grill-me` 1A–7A 全量共识）

本阶段趁 M5 Shadow 免疫规则在本地积累真实样本的窗口期插入交付，解决三大核心产品升级：
1. **彻底扁平化概念（1A）**：对外产品语义与设置页 UI 放弃容易混淆的 `L0–L3` 阶梯编号，改为按物理作用命名的 3 种正交形态——**「硬门禁」**（PreToolUse/Stop 物理拦截或提交前必检，0 Token 占上下文）、**「一键脚本」**（多步操作收成 1 条 `scripts/run.sh` 确定性命令）、**「文字备忘」**（仅保留确实写不成代码的极简偏好）；底层 JSON/SQLite 枚举字段 100% 向后兼容。
2. **机械优先 + 废除逆向降级（2A）**：沉淀严格遵循「硬门禁 > 一键脚本 > 极短文字备忘（≤2 行）」；彻底删掉 [active-observability.ts](file:///Users/qianyuchen/work/agentBuild/src/domain/distillation/active-observability.ts) 里“一键脚本长期 0 调用时建议 `downgrade_to_l1`（降回文字废话）”的反模式，改为直接建议 **停用/归档**。
3. **本机全盘 Skill & 规则消融体检（3A + 4A · 差异化卖点）**：
   - 将 @poteto 病毒级「Skill 消融 / 把废话变代码」理念直接产品化为 Vigil 0-Token 内建体检：自动扫描本机全局 + 活跃项目全部 Skills、规则与 `AGENTS.md`/`CLAUDE.md`，结合近 30 天跨宿主真实会话日志（`transcript.jsonl` 等）统计每份资产的 **字节数、估算首轮常驻 Token、30 天实际被 Agent 打开次数**；
   - 自动标出 **0 读取僵尸 Skill** 与 **正文中可机械化为 0-Token 硬门禁的条文**；
   - 零风险两段式操作：外部僵尸 Skill / 独立规则支持一键**可逆归档停用**（移至 `~/.vigil/ablation-archive/` 并记入 `manifest.json`，随时一键还原，绝不 `rm`）；项目级 `AGENTS.md`/`CLAUDE.md` 不可随意移走，提供**预填实测数据的一键复制精准消融 Prompt** 贴给项目 Agent 改代码/补测试后删废话。
4. **会话维度水位线与换窗审计（5A）**：基于 M5 `immune_traces`（`category = 'hygiene'`）按 `sessionId` 聚合会话级换窗/压缩审计账单，附带事后反事实效果回填（采纳压缩/切窗 vs 忽略继续跑后延迟恶化/报错 vs 自行恢复），支持列表内一键「标为误报」校准阈值。
5. **零顶层 Tab 膨胀（6A）**：
   - 「上下文消融」作为 `经验资产库`（`HarnessWorkshopSubtab`）的子 Tab；
   - 「会话换窗审计」并入 `省时防浪费`（`CostAuditView`）内作为二选一子视图（`耗能解剖` | `会话换窗审计`）。

---

## 二、不可逾越的架构与工程红线

1. **六边形纯度（`npm run check:purity` 必须 0 违例）**：
   - `src/domain/**` 严禁 import `node:*`、`../adapters/*`、`../app/*`、`../ports/*`；
   - `src/ports/**` 只能从 `../domain/types.js` 引入领域类型；
   - 所有共享 DTO 一律先定义在 `src/domain/types.ts`。
2. **零破坏、零 LLM 依赖、严格测试隔离**：
   - 全盘消融体检与会话换窗审计**100% 确定性算法（0 LLM 调用）**；
   - 归档/还原操作严禁 `rm -rf`、严禁路径穿越、严禁归档项目根目录 `AGENTS.md`/`CLAUDE.md` 或系统内置只读目录；
   - 所有单测必须使用临时目录与临时 SQLite 路径，严禁触碰用户真实 `~/.smartflow/trace.db`、`~/.vigil/` 或真实 Skill 目录；
   - 全程 TypeScript `strict: true`，ESM `NodeNext` 相对路径带 `.js` 扩展名；
   - macOS 26 渲染红线：SwiftUI 视图严禁 `.blur(...)`、`.compositingGroup()`、无英文 eyebrow、无渐变文字、无 emoji 图标；
   - 严禁擅自执行 `git commit` 或 `git push`。

---

## 三、执行拓扑图（线性契约 → 两轮文件互斥并行 → 收口验收）

```mermaid
flowchart LR
  S0["Stage 0 · 线性\n契约 / 端口 / IPC 锁定\n(主控独占)"]
  T1A["Stage 1 · Track 1A\n纯领域消融评估 + 会话换窗审计\n+ 扁平化去降级\n(并行 Worker)"]
  T1B["Stage 1 · Track 1B\n本机全盘 Skill/日志扫描\n+ 可逆归档适配器\n(并行 Worker)"]
  T2A["Stage 2 · Track 2A (TS)\nAdapter 装配 + Daemon IPC\n+ CLI (ablation / hygiene-audit)\n(并行 Worker)"]
  T2B["Stage 2 · Track 2B (Swift)\nSwift 协议/Store + 既有页\nL1-L3 扁平命名改造\n(并行 Worker)"]
  S3["Stage 3 · 线性收口\nmacOS 上下文消融 & 换窗审计视图\n+ 全量门禁 + mcak dev + Roadmap\n(主控验收)"]

  S0 --> T1A
  S0 --> T1B
  T1A --> T2A
  T1B --> T2A
  S0 --> T2B
  T2A --> S3
  T2B --> S3
```

---

## 四、分阶段任务书与文件所有权

### Stage 0（线性 · 必须先完成）：锁定共享类型契约、端口与 IPC 协议
**执行角色**：主控 Agent 单独完成，通过 `npm run check:purity && npm run typecheck` 后再进入 Stage 1。

- **独占文件**：
  - `src/domain/types.ts`
  - `src/ports/index.ts`
  - `src/ports/live.ts`
- **交付契约**：
  1. 在 `src/domain/types.ts` 新增（只增不改既有字段，保持 100% 向后兼容）：
     - **上下文消融体检 DTO**：
       - `ContextAssetKind = 'skill' | 'instruction_doc' | 'rule_file'`
       - `ContextAssetScope = 'global' | 'project'`
       - `ContextAblationVerdict = 'active' | 'zombie_unused' | 'mechanical_candidate' | 'low_usage' | 'archived'`
       - `MechanicalGuardSuggestionKind = 'command_guard' | 'code_rule' | 'delivery_contract'`
       - `MechanicalRuleCandidate`：`lineExcerpt: string`、`suggestedGuardKind: MechanicalGuardSuggestionKind`、`reason: string`
       - `ContextAssetAuditItem`：`id`、`name`、`path`、`kind`、`scope`、`hostSource`、`byteSize`、`estimatedTokens`、`alwaysInPrompt: boolean`、`indexEstimatedTokens: number`、`openCount30d: number`、`lastOpenedAt?: number`、`verdict: ContextAblationVerdict`、`canArchive: boolean`、`archivedAt?: number`、`originalPath?: string`、`mechanicalCandidates: readonly MechanicalRuleCandidate[]`、`recommendation: string`
       - `ContextAblationSnapshot`：`scannedAt`、`windowDays`、`scannedSessionsCount`、`totalAssets`、`totalAlwaysInPromptTokens`、`zombieCount`、`zombieEstimatedTokens`、`mechanicalCandidateCount`、`archivedCount`、`items: readonly ContextAssetAuditItem[]`、`ablationPrompt: string`
       - `ContextAblationActionResult`：`ok: boolean`、`action: 'archive' | 'restore'`、`assetId: string`、`archivePath?: string`、`restoredPath?: string`、`error?: string`、`snapshot?: ContextAblationSnapshot`
     - **会话维度水位线与换窗审计 DTO**：
       - `HygieneGuidanceTier = 'compact_recoverable' | 'rollover_recommended' | 'urgent_rollover'`
       - `HygieneSessionOutcome = 'adopted_compacted' | 'adopted_rolled_over' | 'ignored_degraded' | 'ignored_recovered' | 'false_positive' | 'pending'`
       - `SessionHygieneAuditEvent`：`traceId`、`timestamp`、`tier: HygieneGuidanceTier`、`primaryReason: string`、`summary: string`、`contextFillRatio?: number`、`compactionCount?: number`、`recentMedianLatencyMs?: number`、`activeWindowImageCount?: number`、`userFeedback: ImmuneUserFeedback`、`counterfactualStatus: ImmuneCounterfactualStatus`、`extraWastedMs?: number`、`note?: string`
       - `SessionHygieneAuditRow`：`sessionId`、`projectKey`、`agent`、`firstAlertAt`、`lastAlertAt`、`totalAlerts`、`compactSuggestedCount`、`rolloverSuggestedCount`、`urgentRolloverCount`、`latestTier: HygieneGuidanceTier`、`outcome: HygieneSessionOutcome`、`outcomeSummary: string`、`peakContextFillRatio?: number`、`peakLatencyMs?: number`、`falsePositiveCount: number`、`events: readonly SessionHygieneAuditEvent[]`
       - `SessionHygieneAuditSnapshot`：`generatedAt`、`sinceDays`、`totalSessions`、`totalAlerts`、`adoptedCount`、`ignoredDegradedCount`、`ignoredRecoveredCount`、`falsePositiveCount`、`adoptionRate: number | null`、`falsePositiveRate: number | null`、`sessions: readonly SessionHygieneAuditRow[]`
  2. 在 `src/ports/index.ts` 新增 `ContextAblationPort`（严格只从 `../domain/types.js` 引入类型）：
     - `scan(options?: { readonly windowDays?: number; readonly projectDirs?: readonly string[] }): Promise<ContextAblationSnapshot>`
     - `archiveAsset(assetId: string): Promise<ContextAblationActionResult>`
     - `restoreAsset(assetId: string): Promise<ContextAblationActionResult>`
  3. 在 `src/ports/live.ts` 新增向后兼容 IPC 消息与 Server Handler：
     - Client -> Server：`context_ablation_scan`（可选 `windowDays?: number`）、`context_ablation_archive`（`assetId: string`）、`context_ablation_restore`（`assetId: string`）、`hygiene_session_audit`（可选 `sinceDays?: number`）
     - Server -> Client：`context_ablation_snapshot`、`context_ablation_action_result`、`hygiene_session_audit_result`
     - `PulseIpcServerHandlers` 增补可选回调：`onContextAblationScan`、`onContextAblationArchive`、`onContextAblationRestore`、`onHygieneSessionAudit`。
- **Stage 0 验收**：`npm run check:purity && npm run typecheck` 全绿。

---

### Stage 1（两路严格文件互斥并行 · Hydrogen 并行子任务）

> **并发纪律**：Track 1A（纯领域内核）与 Track 1B（文件系统扫描 + 跨宿主日志打开统计 + 可逆安全归档）**零文件重叠**，严禁触碰 Stage 0 契约文件或互相修改对方文件。

#### Track 1A：纯领域消融评估内核 + 会话换窗审计聚合器 + 扁平化去降级修复
- **独占文件**：
  - `src/domain/context-ablation.ts`（新建）
  - `src/domain/hygiene-session-audit.ts`（新建）
  - `src/domain/distillation/active-observability.ts`（精准改动：去 `downgrade_to_l1` 反模式 + 扁平化中文描述）
  - `src/domain/index.ts`（补齐 `context-ablation.js` 与 `hygiene-session-audit.js` 导出）
  - `tests/domain/context-ablation.test.ts`（新建）
  - `tests/domain/hygiene-session-audit.test.ts`（新建）
  - `tests/domain/distilled-observability.test.ts`（更新对应断言，验证不再输出 `downgrade_to_l1`）
- **禁止修改**：`src/domain/types.ts`、`src/ports/**`、`src/adapters/**`、`src/app/**`、`macos/**`。
- **核心需求**：
  1. **`src/domain/context-ablation.ts`**（纯确定性 0-Token）：
     - 导出 `RawScannedContextAsset`、`RawArchivedContextAsset`、`BuildContextAblationInput` 接口；
     - 导出 `detectMechanicalRuleCandidates(content: string): readonly MechanicalRuleCandidate[]`：
       - 确定性扫描指令/Skill 正文，找出明显可以转成 0-Token 硬门禁的条款（最多每文件取前 6 条，去重防噪）：
         - `command_guard`：含禁止/严禁/切勿/never/do not run + 高危命令模式（如 `git push --force`、`git commit`、`rm -rf`、`pkill -9`、`kill -9`、`--no-verify` 等）；
         - `code_rule`：含禁止/严禁/must not/forbid + 代码模式（如 `.blur(`、`.compositingGroup`、`node:fs`、`@ts-ignore`、`any`、`console.log` 等）；
         - `delivery_contract`：含修改后必须/每次改动必须/always run/must pass + 校验命令（如 `npm run typecheck`、`vitest`、`swift test`、`check:purity` 等）；
     - 导出 `buildContextAblationSnapshot(input: BuildContextAblationInput): ContextAblationSnapshot`：
       - 判定每个未归档资产的 `verdict`：
         - `kind === 'skill'` 且 `openCount30d === 0` 且 `scannedSessionsCount >= 3` → `'zombie_unused'`（标出僵尸节省 Token）；
         - `kind !== 'skill'`（如 `AGENTS.md` / `CLAUDE.md` / `.cursor/rules`）且 `mechanicalCandidates.length >= 2` → `'mechanical_candidate'`；
         - `kind === 'skill'` 且 `openCount30d === 1` → `'low_usage'`；
         - 其余 → `'active'`；已归档项 → `'archived'`；
       - 排序策略：僵尸（按 Token 降序）> 可转硬门禁（按候选数 + Token 降序）> 低频 > 活跃 > 已归档；
       - 生成高质量 **预填实测数据的土豆姐式精准消融 Prompt（`ablationPrompt`）**：列出当前本机扫描出的僵尸 Skill 清单、高首轮常驻 Token 文档与可机械化条文摘录，要求项目 Agent 按「1. 能写 lint/hook/测试的先转成机械检查并删 prose → 2. 删掉复述代码/类型的废话 → 3. 仅保留极简不可约判断并跑全量验证」执行。
  2. **`src/domain/hygiene-session-audit.ts`**（纯确定性 0-Token）：
     - 导出 `classifyHygieneTraceTier(trace: ImmuneTraceRecord): HygieneGuidanceTier`（严格与 macOS `DeliveryHandoffEngine` 规则对齐：`memory_drift_compounded` → `urgent_rollover`；新窗 `compactionCount < 2` 且仅 `multimodal_bloat` 或 `context_fill_high` 无不可恢复恶化 → `compact_recoverable`；其余 → `rollover_recommended`）；
     - 导出 `evaluateHygieneCounterfactual(trace: ImmuneTraceRecord, subsequentFacts: readonly FactEvent[], nowMs: number): ImmuneCounterfactualResult`：
       - 若后续出现 `compaction` 事实 → `status: 'confirmed_waste'`（`note: '用户采纳并执行了压缩（adopted_compacted）'`）；
       - 若提醒后会话直接收口不再继续（超过 10 分钟无新 `user_prompt` 且无后续步骤）→ `status: 'confirmed_waste'`（`note: '会话在提醒后结束或切换新窗（adopted_rolled_over）'`）；
       - 若用户忽略提醒继续对话（后续 ≥ 2 轮 `assistant_note`）：计算后续响应耗时或报错情况，若后续中位耗时较触发时恶化 `>= 1.25x`（且 `>= 8s`）或出现连续错误 → `confirmed_waste`（`note: '忽略后继续运行，响应进一步变慢或报错（ignored_degraded）'`，计算 `extraWastedMs`）；若后续明显顺畅无报错 → `self_recovered`（`note: '忽略后继续运行，响应保持平稳（ignored_recovered）'`）；否则暂留 `pending`；
     - 导出 `buildSessionHygieneAuditSnapshot(traces: readonly ImmuneTraceRecord[], options: { readonly sinceDays: number; readonly generatedAt: number }): SessionHygieneAuditSnapshot`：
       - 只取 `category === 'hygiene'` 记录按 `sessionId` 分组，计算每会话提醒分布、峰值水位/延迟、综合 `outcome`（`adopted_compacted` / `adopted_rolled_over` / `ignored_degraded` / `ignored_recovered` / `false_positive` / `pending`）与全局采纳率 / 误报率。
  3. **`src/domain/distillation/active-observability.ts`**：
     - 在 `evaluateL2Rule`（约 L330–L339）：长期 0 调用时不再返回 `recommendation: 'downgrade_to_l1'`，改为 `recommendation: 'disable'`、`recommendationLabel: '建议停用归档'`、`verdictReason: '启用 N 天、历经 M 个会话仍 0 调用，建议停用或归档（不降级为占上下文的文字备忘）'`；
     - 同步把文件内所有面向用户的中文 `statusLabel` / `verdictReason` / `recommendationLabel` 替换为扁平语义（`硬门禁`、`一键脚本`、`文字备忘`，不出现 `L1/L2/L3` 编号）。
- **验收命令**：`npm run check:purity && npm run typecheck && npx vitest run tests/domain/context-ablation.test.ts tests/domain/hygiene-session-audit.test.ts tests/domain/distilled-observability.test.ts`。

#### Track 1B：本机全盘 Skill/规则扫描 + 跨宿主 30 天打开次数统计 + 可逆安全归档工具
- **独占文件**：
  - `src/adapters/managed-artifacts/context-ablation-fs.ts`（新建）
  - `tests/adapters/context-ablation-fs.test.ts`（新建）
- **禁止修改**：`src/domain/**`、`src/ports/**`、`src/app/**`、`src/adapters/managed-artifacts/fs-artifact-registry.ts`、`macos/**`。
- **核心需求**：
  1. 导出 `scanRawContextAssets(options: ContextAblationFsOptions)`：
     - 支持注入 `homeDir`、`vigilRoot`、`projectDirs`（测试 100% 隔离不碰真实 `$HOME`）；
     - 扫描并去重（按 realpath/canonicalPath）：
       - 全局 Skills：`~/.gemini/config/skills/**/SKILL.md`、`~/.agents/skills/**/SKILL.md`、`~/.claude/skills/**/SKILL.md`、`~/.codex/skills/**/SKILL.md`、`~/.pi/agent/skills/**/SKILL.md`（跳过 `antigravity/builtin/skills` 系统内置只读目录，绝不让用户误归档宿主内置 Skill！）；
       - 全局指令文件：`~/.gemini/config/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`、`~/.pi/agent/AGENTS.md`、`~/.workbuddy/AGENTS.md`、`~/.dsh/AGENTS.md`；
       - 项目级指令/规则文件：每个 `projectDir` 下的 `AGENTS.md`、`CLAUDE.md`、`.cursorrules`、`.cursor/rules/*.{md,mdc}`、`.github/copilot-instructions.md`；
     - 计算精确 `byteSize`、`estimatedTokens`（中英混合估算：`Math.ceil(cjkChars * 1.6 + asciiChars / 4)`）、`indexEstimatedTokens`（Skill 按 frontmatter name+description 估算常驻索引 Token，指令文档等于 `estimatedTokens`）、`alwaysInPrompt`（`kind !== 'skill'` 为 `true`）、`canArchive`（仅全局/外部 Skill 目录与 `.cursor/rules/*` 允许归档；项目根 `AGENTS.md` / `CLAUDE.md` 与全局宿主主配置按安全保守策略标 `canArchive: false` 或仅对 Skill 目录标 `true`——明确规则：**所有非内置用户 Skill 目录 `canArchive: true`，独立 `.cursor/rules/*` 文件 `canArchive: true`，项目根 `AGENTS.md`/`CLAUDE.md` 和全局宿主根 `AGENTS.md`/`CLAUDE.md` 标 `canArchive: false` 防止误破坏协作文档**）；
     - 同时读取 `~/.vigil/ablation-archive/manifest.json` 列出当前已归档条目（支持还原）。
  2. 导出 `countTranscriptAssetOpens(assets, options: { homeDir, windowDays, nowMs, maxSessions? })`：
     - 扫描近 `windowDays`（默认 30 天）内最新最多 200 份跨宿主会话日志（Antigravity `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`、Claude `~/.claude/projects/**/*.jsonl`、Codex `~/.codex/sessions/**/*.jsonl`、Pi `~/.pi/agent/sessions/**/*.jsonl`）；
     - **精确区分「真实打开读取」vs「系统提示词注入」**：
       - 仅从工具调用入参（`read_file` / `Read` / `view_file` / `cat` / `open` 目标路径包含该文件/Skill 目录路径，或 `<skill name="...">` 调用标签）计数 `openCount30d` 与 `lastOpenedAt`；**绝不**把 `Available skills:` 系统提示词列表误算成“已使用”！
     - 单文件流式/上限读取保护（跳过 >20MB 的超大日志尾读或分段扫描，总扫描耗时控制在百毫秒级，fail-open 不抛错）。
  3. 导出 `archiveContextAssetSafe(assetId, assetMap, options)` 与 `restoreContextAssetSafe(assetId, options)`：
     - 归档：校验 `canArchive === true`、校验路径在允许根目录下（拒绝路径穿越和系统目录），原子移动（`rename`，跨卷兜底 `cp + rm`）整个 Skill 目录（或单个 rule 文件）到 `~/.vigil/ablation-archive/<safeArchiveKey>/payload`，并原子写 `manifest.json`；
     - 还原：从 `manifest.json` 读取 `originalPath`，若原路径已存在新文件则安全报错不覆盖，否则原子移回原位并从 `manifest.json` 移除条目。
- **验收命令**：`npm run typecheck && npx vitest run tests/adapters/context-ablation-fs.test.ts`（覆盖全局/项目多类型扫描、跳过内置目录、系统提示词不误算打开次数、工具真实 `read_file` 准确计数、安全归档+一键还原全闭环、拒绝归档项目根 `AGENTS.md`、拒绝路径穿越）。

---

### Stage 2（两路严格文件互斥跨栈并行 · 依赖 Stage 1 全部通过）

> **并发纪律**：Track 2A 独占 TypeScript 侧（Adapter 装配 + IPC + Daemon + CLI），Track 2B 独占 Swift 侧（ProtocolModels + PulseStore + 既有设置页扁平命名改造），**100% 跨语言零文件重叠**！

#### Track 2A（TypeScript）：Adapter 装配 + Daemon IPC/反事实结算 + CLI 子命令
- **独占文件**：
  - `src/adapters/managed-artifacts/fs-context-ablation.ts`（新建：薄封装 `FsContextAblationAdapter implements ContextAblationPort`，组合 Track 1B 扫描/归档 + Track 1A 纯评估器）
  - `src/adapters/ipc/unix-socket-server.ts`（接入 4 条新 IPC 路由：`context_ablation_scan` / `archive` / `restore`、`hygiene_session_audit`）
  - `src/app/daemon/immune-trace-coordinator.ts`（新增 `getHygieneSessionAudit(sinceDays)` + 在 `settlePendingCounterfactuals` 中支持结算 `category === 'hygiene'` 追溯的反事实效果）
  - `src/app/live-daemon.ts`（最小化实例化 `FsContextAblationAdapter` 并在 IPC handler 透传活跃项目目录 `projectDirs` 与 4 条新回调）
  - `src/app/immune-cli.ts`（新增 `runContextAblationCommand` 与 `runHygieneAuditCommand`）
  - `src/app/cli.ts`（注册 `ablation [--days 30] [--json]` 与 `hygiene-audit [--since-days 14] [--json]` 子命令与帮助文本）
  - `tests/app/m65-ablation-and-hygiene-audit.test.ts`（新建端到端集成测试）
- **禁止修改**：`src/domain/**`、`src/ports/**`、`macos/**`。
- **验收命令**：`npm run check:purity && npm run typecheck && npx vitest run tests/app/m65-ablation-and-hygiene-audit.test.ts tests/app/immune-trace-coordinator.test.ts tests/app/immune-cli.test.ts`。

#### Track 2B（Swift）：协议模型 + Store 状态通道 + 既有页面 `L1–L3` 彻底扁平化
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`（新增 `ContextAssetKind` / `ContextAssetScope` / `ContextAblationVerdict` / `MechanicalGuardSuggestionKind` / `MechanicalRuleCandidate` / `ContextAssetAuditItem` / `ContextAblationSnapshot` / `ContextAblationActionResult` / `HygieneGuidanceTier` / `HygieneSessionOutcome` / `SessionHygieneAuditEvent` / `SessionHygieneAuditRow` / `SessionHygieneAuditSnapshot` 与对应 4 组 Client/Server IPC 消息编解码，全部采用稳健 `tolerant` + 未知枚举兜底）
  - `macos/Sources/AgentPulseNotch/State/PulseStore.swift`（新增 `contextAblationSnapshot`、`isContextAblationLoading`、`contextAblationActionAssetId`、`hygieneSessionAudit`、`isHygieneSessionAuditLoading` 状态，以及 `refreshContextAblation(windowDays:)`、`archiveContextAsset(assetId:)`、`restoreContextAsset(assetId:)`、`refreshHygieneSessionAudit(sinceDays:)` 方法，并在收到 `immune_trace_feedback_result` 后同步刷新 `hygieneSessionAudit` 内的误报标记）
  - `macos/Sources/AgentPulseNotch/Views/Settings/ExperienceDistillView.swift`（全面清除用户可见的 `L1` / `L2` / `L3` 编号文案，统一为扁平语义：**「硬门禁」/「一键脚本」/「文字备忘」**；保留底层 enum 兼容）
  - `macos/Sources/AgentPulseNotch/Views/Settings/DistilledObservabilityView.swift`（同上：全面扁平化展示文案，把 `downgradeToL1` 历史兜底文案也显示为「建议停用归档」）
  - `macos/Tests/AgentPulseProtocolTests/M65AblationAndHygieneAuditTests.swift`（新建：覆盖 M6.5 全部新 DTO/IPC 编解码、未知枚举兜底、PulseStore 状态同步与误报回写）
- **禁止修改**：`src/**`、`tests/**`、`macos/Sources/AgentPulseNotch/Views/Settings/SettingsView.swift`、`CostAuditView.swift`。
- **验收命令**：`swift test --package-path macos --filter "M65AblationAndHygieneAuditTests|DistilledObservabilityViewTests|DistillationV2SettingsUITests|ProtocolDecodingTests|P1SwiftUIHygieneTests"`（沙箱阻拦则汇报待主控宿主机跑）。

---

### Stage 3（线性收口 · macOS 两大新子视图 + 全量验收 + 本机生效）

**执行角色**：主控 Agent 统筹（可派 1 个 macOS Hydrogen 子任务专注新建两个设置页子视图并接入 `SettingsView` / `CostAuditView`，主控复审 + 全量门禁 + `mcak dev` + Daemon 重启）。

- **改动范围（严格遵守 macOS 26 渲染红线与设置页设计规范：无 `.blur`、无 `.compositingGroup`、无英文 eyebrow、无渐变文字、无 emoji、零新增顶层 Tab）**：
  1. `macos/Sources/AgentPulseNotch/Views/Settings/ContextAblationView.swift`（新建）：
     - 顶部紧凑指标卡：本机资产总数、首轮常驻 Token 税、僵尸 Skill 数量（可释放 Token）、可转硬门禁条文数，右上角「重新体检」与「复制精准消融 Prompt」按钮；
     - 轻量分段筛选：`全部` / `僵尸 0 读取` / `可转硬门禁` / `已归档`；
     - 每条资产清晰呈现：名称 + 类型微标（`Skill` / `指令文档` / `规则文件`）+ 宿主来源 + 首轮 Token / 体积 + `近 30 天打开 N 次`；
       - 若有可转硬门禁的条文，支持展开查看具体摘录与建议转成的门禁类型；
       - 若 `canArchive == true` 且未归档：提供克制的「归档停用」按钮（可逆提示）；已归档条目提供「还原」按钮；
  2. `macos/Sources/AgentPulseNotch/Views/Settings/SessionHygieneAuditView.swift`（新建）：
     - 顶部紧凑汇总：近 14 天受监控会话数、总提醒次数、采纳率、忽略后恶化次数、误报率（含时间窗切换 `7 天 / 14 天 / 30 天` + 刷新按钮）；
     - 会话维度审计列表：每行展示项目名、宿主图标、提醒构成（`/compact` 次数 + 开新窗次数）、峰值水位/响应耗时、事后反事实结论胶囊（`已采纳压缩` / `已切新窗` / `忽略后变慢` / `忽略后平稳` / `已标误报` / `观察中`）；
     - 点击单条会话展开明细时间线：逐条展示触发时的指标摘要、反事实备注，并支持直接点「标为误报」写回 M5 `Trace Ledger`；
  3. `macos/Sources/AgentPulseNotch/Views/Settings/SettingsView.swift`：
     - 在 `HarnessWorkshopSubtab` 新增 `case contextAblation`（标题 `"上下文消融"`），加入 `HarnessWorkshopSubtab.allCases`，在 `经验资产库` 页面渲染 `ContextAblationView(store: store)`；同步检查该文件内残留的 `L1/L2/L3` 展示文案统一扁平化；
  4. `macos/Sources/AgentPulseNotch/Views/Settings/CostAuditView.swift`：
     - 在 `省时防浪费` 顶部增加轻量子视图切换（`耗能解剖` | `会话换窗审计`），切换到后者时渲染 `SessionHygieneAuditView(store: store)`（零新增顶层 Tab）；
  5. 补齐离屏渲染单测到 `M65AblationAndHygieneAuditTests.swift`（确保 `ContextAblationView` 与 `SessionHygieneAuditView` 均通过离屏渲染与 `P1SwiftUIHygieneTests` 扫描）；
  6. 全部门禁通过后更新 `docs/ROADMAP.md` 勾选 Milestone 6.5 各项为 `[x]`。

- **最终全量验收门禁（全部绿灯才算 Milestone 6.5 完成）**：
  1. `npm run check:purity`
  2. `npm run typecheck`
  3. `npm run build`
  4. `npm run eval:golden`（24/24 PASS，0 FP / 0 FN）
  5. `npm run test:pulse`
  6. `npm run test:smartflow`
  7. `swift test --package-path macos --filter "M65AblationAndHygieneAuditTests|DistilledObservabilityViewTests|DistillationV2SettingsUITests|SessionHygieneTests|ProtocolDecodingTests|P1SwiftUIHygieneTests|WaveCardVisualHierarchyTests"`
  8. 实机 CLI 冒烟验证：`node dist/app/cli.js ablation --days 30` 与 `node dist/app/cli.js hygiene-audit --since-days 14`（在本机真实跑出你机器上的 Skill 消融红黑榜与会话换窗审计结果！）
  9. 本机生效：`launchctl kickstart -k gui/501/com.agentpulse.daemon` 热重启 Daemon + `cd macos && mcak dev` 固定证书重签并优雅重启 `Vigil.app`；**严禁 `git commit` / `git push`**。
