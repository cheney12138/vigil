# AgentPulse 六边形架构与状态机设计

## 1. 六边形架构分层（Ports & Adapters）

```text
  Inbound Adapters (Driving)                     Outbound Adapters (Driven)
  ┌──────────────────────────┐                   ┌──────────────────────────┐
  │ adapters/pi-jsonl        │                   │ adapters/diagnoser/noop  │
  │ (M3) adapters/pi-beacon  │                   │ (M2) diagnoser/llm-fast  │
  │ (M4) adapters/claude-code│                   │ (M2) git-ground-truth    │
  └────────────┬─────────────┘                   └────────────▲─────────────┘
               │ EventIngestionPort                           │ Outbound Ports
               ▼                                              │
  ┌───────────────────────────────────────────────────────────┴─────────────┐
  │                       src/domain (Pure Domain Core)                     │
  │  • types.ts            — 三层隔离数据契约 (Fact / Derived / Annotation)  │
  │  • action-classifier.ts— 确定性动作分类与错误指纹归一化                   │
  │  • lifecycle-fsm.ts    — 会话生命体征状态机                              │
  │  • episode-projector.ts— 阶段自动切分与证据分级状态机                    │
  │  • anomaly-engine.ts   — L1 硬异常规则 + 健康灯 + L2 闸门与反查护栏      │
  │  • session-engine.ts   — Append-only 账本与投影聚合器                    │
  └────────────┬────────────────────────────────────────────────────────────┘
               │ SessionQueryPort / ReplayService
               ▼
  ┌──────────────────────────┐
  │ src/app (CLI / Daemon)   │
  │ (M4) SwiftUI Shell via   │
  │      Unix Socket IPC     │
  └──────────────────────────┘
```

## 2. 防模型漂移的 4 条数据结构铁律

1. **物理三层隔离**：`FactEvent`（原始事实）→ `Episode` / `RuleAlert`（纯算法投影）→ `SemanticAnnotation`（概率外挂批注）。LLM 只能贴批注，绝不改写前两层状态。
2. **证据锚定与核心反查 (`verifyAnnotation`)**：模型批注必须附带 `citedFactIds`，内核确定性反查 ID 存在性并检验是否与 Layer 2 客观事实矛盾（如无任何验证通过命令却宣称 `grounded_progress`），矛盾即标记 `rejected_hallucination` 并降级回 L1。
3. **严格介入闸门 (`shouldTriggerL2`)**：平时 0 调用；仅在 L1 触发黄/红灯复核、阶段闭环、或用户显式请求时放行。
4. **零模型底线可用 (`NoOpDiagnoserAdapter`)**：拔掉任何 LLM 依赖，阶段脉络、证据徽章、异常红黄灯和模板纠偏药方依然 100% 正常工作。

## 3. 三大正交状态机

- **LifecycleFSM**：`idle` ↔ `thinking` ↔ `executing_tool` ↔ `waiting_user` / `compacting` / `aborted` / `stalled`
- **EpisodeWorkFSM**：`idle` → `exploring (static_only | runtime_probed)` → `mutating` → `verifying` → `recovering` → `settled`
- **HealthGateFSM**：基于 5 条确定性硬规则独立计算 `healthy` (绿) / `watch` (黄) / `alert` (红)：
  1. `unverified_mutation_streak`：无实证连续修改（连续改 >= 3 次且期间零 probe/verify）
  2. `error_loop`：同指纹报错连续触发 >= 3 次
  3. `file_churn`：单文件无成功验证间隔下连续改写 >= 4 次
  4. `scope_drift`：修改目录数显著超出探索期焦点集合
  5. `duplicate_read`：同文件区间重复读取 >= 3 次（上下文失忆/重复检索）
