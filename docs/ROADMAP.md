# AgentPulse 产品演进路线图 (Roadmap)

## 产品愿景
给重度使用 Coding Agent 跑长任务/疑难排障的开发者装一台 **macOS 原生轻量「心电监护仪」**：
零侵入旁观执行过程，将黑盒工具调用压缩为人类秒懂的阶段脉络，在 Agent 陷入**无实证盲猜 / 死循环 / 范围失控 / 上下文失忆**的瞬间亮灯告警，并一键开出高密度「纠偏药方」。

---

## Milestone 1（当前阶段）：六边形 TS 内核 + Pi JSONL 离线回放验证
**目标**：在零 LLM、零 UI 干扰下，把核心数据结构、三大正交确定性状态机和 Pi Adapter 打磨到高准确率、低误报。
- [ ] 建立六边形架构骨架（`domain` / `ports` / `adapters` / `app`）与严格依赖红线
- [ ] 实现统一 `FactEvent` 账本与三层隔离数据结构
- [ ] 实现 L1 确定性内核：`ActionClassifier`、`LifecycleFSM`、`EpisodeWorkFSM`、`AnomalyEngine`（5 大硬指标）+ `verifyAnnotation` 反查护栏
- [ ] 实现 `PiJsonlAdapter`（支持 Pi v3 树形分支重建、toolCall/toolResult 关联、`durationMs` 与 `edit.details.diff` 提取、compaction 处理）
- [ ] 实现 `NoOpDiagnoserAdapter`（纯确定性兜底与模板纠偏药方）
- [ ] 实现离线回放 CLI（`list` / `replay`），使用本机真实 Pi 长会话进行准确率与误报率调优

## Milestone 2：L2 旁路语义诊断闸门 + 黄金回放评估集
**目标**：受控引入轻量旁路模型（兼容云端快模型 & Apple Silicon 本地模型），压低 L1 误报并生成高质量语义摘要与纠偏药方。
- [ ] 实现 `InterventionGate` 节流调度（仅在 L1 黄/红灯复核、阶段闭环、用户主动请求时放行）
- [ ] 实现 `CloudFastModelAdapter` & `LocalMLXAdapter`（严格 JSON Schema + `citedFactIds` 证据锚定）
- [ ] 实现 `GitGroundTruthAdapter`（阶段边界读取 `git diff --stat` 校验客观变动）
- [ ] 沉淀脱敏黄金回放测试集（Golden Fixtures），建立抗模型漂移自动回归基准

## Milestone 3：实时监听 Daemon + Pi 轻量心跳扩展 + 本地 IPC
**目标**：从“事后离线回放”升级为“毫秒级实时盯盘”。
- [ ] 文件尾部增量流监听（`fs.watch` + offset checkpoint），实时增量更新多会话状态
- [ ] 编写 `~/.pi/agent/extensions/agent-pulse-beacon.ts` 只读轻量心跳扩展（补齐思考中/长命令/权限弹窗/`agent_settled`/子 Agent 归属）
- [ ] 暴露本地 Unix Domain Socket / WebSocket 订阅服务（推送不可变 `SessionProjection` 视图快照）

## Milestone 4：macOS 原生 SwiftUI 伴生壳 + 多 Agent 扩展
**目标**：交付高质感、低打扰的日常主力工具，并横向打通主流 Agent 生态。
- [ ] SwiftUI 菜单栏状态灯 + 迷你悬浮胶囊（3 级渐进式信息披露）
- [ ] 单会话深度诊断面板 + 顶部极简多会话红绿灯切换 + 一键复制纠偏药方
- [ ] 横向新增适配器：`ClaudeCodeAdapter`、`CodexAdapter`、`OpenCodeAdapter`、`ACPAdapter`

---

## 待办清单（Backlog / TODO）

- [ ] **（重点演进方向 · P1）数据驱动的跨 Harness Good Case 自动挖掘与反哺（让 Harness 互相学习）**：
  - **核心背景**：当前「能效工坊」里的跨宿主最佳实践 Playbook（如清单锚定、子代理文件互斥、小活直改等）仍为人工静态沉淀。实际上 Vigil 已持续采集全宿主统一行为轨迹与结果指标（并行度、返工/回滚率、构建测试一次通过率、缓存命中率、卡死率、任务阶段可见性等）——此前将 Antigravity GUI 的「任务步骤清单」范式迁移到 Pi 后，已直观验证了跨宿主能力迁移的价值。
  - **目标方案（三层闭环）**：
    1. **行为链路分阶段切片**：将跨 Harness 的真实执行轨迹按环节拆解（如「任务拆解与阶段锚定 → 上下文检索与读码 → 并行/串行修改 → 构建与测试回归 → 失败归因与回滚」）；
    2. **Good Case 环节自动识别**：横向对比同类任务在不同 Harness 下的行为路径与结果指标，自动标出某家 Harness 在哪个具体环节呈现显著 Good Case（高通过率 / 低返工 / 高并行 / 清晰步骤推进），提炼出可解释的“为什么好”的动作结构与数据背书；
    3. **跨宿主迁移与前后观测**：将提炼出的 Good Case 范式抽象成与宿主解耦的可安装 Playbook / 行为规则，一键迁移给弱势 Harness，并复用「已启用与审计 / 能效对比」持续观测迁移前后的返工率、并行度与通过率变化。
- [ ] **（低优先级）权限拖拽浮窗精准跳转辅助功能 TCC 列表**：新用户通过「隐私与安全性 → 仍要打开 Vigil」放行后，macOS 13+ 已打开的 `System Settings` 单窗口会吞掉 `?Privacy_Accessibility` 深链参数导致停在原页。后续统一封装 `openAccessibilityPrivacyPane()`（升级至 `com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility`，仅在用户主动点击时 `settingsApp.terminate()` 优雅退出后重开，并延长 `PermissionDragOverlay` 窗口消失宽限期），同时在 `PermissionDragPanelContentView` 补一个「直达列表 ↗」小按钮；启动首次贴窗时先温和 `open` 一次深链（不关闭用户已有窗口）。

