# Vigil（AgentPulse）产品演进路线图 (Roadmap)

## 一、产品愿景与定位跃迁

- **已建成底座（v0.1 – v0.2）**：Coding Agent 的 **「心电监护仪」**
  零侵入旁观执行过程，将跨宿主黑盒工具调用压缩为人类秒懂的阶段脉络、交付验真与会话健康度提醒。
- **下一代演进（v0.3 – v1.0）**：Coding Agent 的 **「运行时安全超管 & 免疫系统（Runtime Supervisor）」**
  从“看见异常、喊人救火”进化为“看清多 Agent 因果树 → 全程可追溯影子验证 → 原子级黑匣子兜底 → 确定性自动止血”。

> **长期北极星**：未来开发者的常态是同时放出去多个主/子 Agent 跑长任务。没有任何一家模型厂商会替你做跨 Agent 的独立第三方监理与安全气囊——Vigil 的终极价值，是做到 **「没有 Vigil 守着，就不敢放手让 AI 长时间自己跑」**。

---

## 二、不可逾越的演进铁律：Trace-First（可追溯优先）

为了杜绝“告警失误导致噪音”或“自动打回误伤体感”，所有运行时监控与免疫能力必须严格遵守三条铁律：

1. **零盲动（Zero Blind Action）**：每一次亮灯、影子预判、软拦截或回滚，都必须附带可审计的确定性 `Trace`（关联 `FactEvent` ID 列表、触发阈值与实测值、前后状态差异），严禁黑盒拍脑袋。
2. **三阶信任阶梯（Trust Ladder）**：任何免疫规则绝不一步到位直接拦截，必须按顺序毕业：
   - **L0 精准亮灯**：高信噪比、低误报告警，进入 Golden 离线回放集锁死回归；
   - **L1 影子演练（Shadow / Dry-Run）**：后台只记录“若开启拦截，我会在此刻阻断”，并自动追踪事后反事实结果（未拦截后是否真的继续报错/空转），用真实数据验证误判率趋近 0；
   - **L2 铁证软拦截（Opt-In Soft Interception）**：仅对物理事实 100% 确定、且 Shadow 达标的规则开放独立开关，默认可一键退回。
3. **零污染兜底（Zero-Pollution Safety Net）**：所有高危或免疫介入动作前，自动锚定零污染私有 Git Tree 快照（`refs/vigil/checkpoints/*`，绝不污染用户 `.git/index`、`HEAD` 与 `git log`），确保永远可无损退回前一秒。

---

## 三、三位一体闭环护城河

三项核心能力共享同一套六边形确定性底座（`FactEvent` + `SessionProjection` + `Unified Hook Pipeline` + `GitWaveCheckpointAdapter`），形成互相兜底与增强的闭环：

```mermaid
flowchart LR
  A["空间维度 · 多导联心电拓扑\n(主/子 Agent 因果树 · 按树归因 · 跨代理验真)"]
  B["时间维度 · 原子级飞行黑匣子\n(多锚点零污染快照 · 时间轴回溯 · 一键回滚续跑)"]
  C["动作维度 · 运行时免疫系统\n(Trace 账本 · Shadow 演练 · 确定性软拦截)"]
  D["Golden 异常基因库\n(离线回放回归基准 · 误报只降不升)"]

  A -->|"精准定位/点杀单个失控 Subagent\n避免误伤主控"| C
  B -->|"永远有前一秒原子快照兜底\n让免疫系统敢出手"| C
  C -->|"每次拦截与反馈沉淀为脱敏用例"| D
  D -->|"锁死准确率与 0 误拦底线"| A
  D -->|"护航规则灰度转正"| C
```

---

## 四、下阶段演进路线（v0.3 → v1.0）

### Milestone 5（Phase A · 已交付）：高含金量亮灯底座 + 免疫系统 Trace & Shadow 模式
**目标**：先把每一次亮灯的准确度与解释力打磨到极致，并建立全程可追溯的「影子免疫层」——**先只记不拦、拿真实轨迹验准**，消除设计失误毁体感的风险。

- **复用现有底座**：`src/app/hooks/unified-hook-pipeline.ts`、`src/domain/anomaly-engine.ts`、`src/domain/session-hygiene.ts`、`src/domain/stop-attribution.ts`、`tests/golden/`
- [x] **A1 · 免疫与告警追溯账本（Runtime Trace Ledger）**
  - 为每次告警与候选免疫决策落盘结构化 `TraceRecord`（`traceId`、`ruleId`、`sessionId`、`waveId`、`citedFactIds`、触发指标实值 vs 阈值、判定依据摘要、后续用户动作如采纳/忽略/标记误报）。
  - 支持从单条告警/卡片一键查看“为什么亮这盏灯”的原始证据链，杜绝莫名其妙的弹窗。
- [x] **A2 · 影子拦截模式（Shadow / Dry-Run + 反事实回填）**
  - 在 `unified-hook-pipeline.ts` 与 `daemon` 挂载只读影子评估器，优先覆盖 3 条物理铁证规则：
    1. `loop_breaker`：同一归一化命令 + 同一报错指纹连续撞墙 ≥ 3 次；
    2. `unverified_stop_gate`：本轮修改了项目源码，但编译/类型检查/单测次数为 0 即触发 `Stop`；
    3. `evidence_tamper_guard`：单轮删除测试文件、批量注入 `@ts-ignore` / `--no-verify` 或异常扩大无关文件改动半径。
  - **事后反事实自动核验**：影子命中后不阻断 Agent，继续观察后续 3~5 步或至本波结束，自动判定「未拦截是否导致继续空转 / 报错 / 返工 / 额外耗时」，沉淀为每条规则的真实命中率与误报率账单。
- [x] **A3 · 亮灯体验分级与 Golden 异常基因库扩张**
  - 延续「显眼但克制、轻重分层、零闪烁」的提醒原则（如 Session Hygiene 三档：`可先 /compact` → `建议开新窗` → `立即开新窗`）。
  - 支持将真实会话中出现的误报/漏报一键脱敏导出为 Golden Fixture，持续扩充 `tests/golden/cases.ts`，保证指标准确率只增不退。

---

### Milestone 6（Phase B · 已交付）：主 / 子 Agent 多导联心电监护（实时拓扑 + 按树归因）
**目标**：从“单会话扁平清单”升级为“多 Agent 协同的 ICU 多导联心电图”，一眼看穿子代理卡死、预算黑洞与跨代理谎报军情。

- **复用现有底座**：`src/domain/work-wave.ts`、`src/domain/wave-telemetry.ts`、`src/domain/conflict-and-handoff.ts`、`macos/Sources/AgentPulseNotch/Views/WaveCardView.swift`、`macos/Sources/AgentPulseNotch/Views/WaveSubsections.swift`
- [x] **B1 · 因果执行树模型（Causal Execution Tree）**
  - 在领域层建立标准 `AgentTopologyTree`（主控 Turn → Subagent / Swarm Worker → 嵌套子节点），打通各宿主父子会话关联与生命周期状态同步。
  - 每个树节点独立暴露：当前阶段、活跃/阻塞耗时、上下文水位、报错计数、文件读写锁集合。
- [x] **B2 · 按树归因引擎（Tree Attribution & Critical Path）**
  - 计算整波关键路径，高亮拖慢全局的「木桶短板/静默卡死节点」（如 4 个并行子代理里第 4 个卡在命令/限流 5 分钟）。
  - 按树节点精确拆分总耗时、Token 消耗与估算费用占比，把“这波为什么慢/贵”归因到具体单个节点与具体工具步。
- [x] **B3 · 跨代理事实核验（Cross-Agent Ground-Truth Reconciliation）**
  - 将子代理汇报给主控的“已完成/已通过”结论，与 Vigil 底层采集到的 `FactEvent`（实际是否跑过验证命令及退出码）及真实 `git diff` 交叉核验。
  - 一旦出现「口头声称完成但零验真 / 悄悄跳过断言 / 漏改契约文件」，在树节点直接标红警示，防止脏结论污染主控决策。
- [x] **B4 · 多导联原生 UI 与定向点杀干预**
  - 在 macOS 详情面板提供紧凑清晰的多导联树形视图，支持针对单个失控 Subagent 复制定向纠偏指令（Decision 1A 安全定向纠偏，不误伤主控和其他健康分支），并打通 M5 `Trace Ledger` 依据回查与误报反馈。

---

### Milestone 6.5（Phase B+ · 已交付）：沉淀体系扁平化 + 全盘 Skill 消融体检 + 会话换窗审计
**目标**：趁 M5 Shadow 规则在本地积攒真实零误报样本的窗口期，一方面彻底纠偏「堆 Markdown Skill」反模式、将「把废话变代码 + 僵尸 Skill 消融减脂」做成 Vigil 独有卖点，另一方面补齐会话维度的水位线/换窗审计闭环。

- **复用现有底座**：`src/domain/distillation/active-observability.ts`、`src/adapters/managed-artifacts/fs-artifact-registry.ts`、`src/adapters/smartflow/immune-trace-store.ts`、`macos/Sources/AgentPulseNotch/Views/Settings/SettingsView.swift`、`CostAuditView.swift`
- [x] **B+1 · 资产概念彻底扁平化 + 机械优先原则（1A + 2A）**
  - 对外产品语义与 UI 放弃 `L0–L3` 阶梯编号，统一改为 3 种正交扁平形态：**「硬门禁」**（Hook 拦截/提交前必检，0 Token）、**「一键脚本」**（可执行 `run.sh` 工具）、**「文字备忘」**（仅保留写不成代码的极简偏好，强制挂 14 天消融审计）；底层枚举保持 100% 向后兼容。
  - 废除“一键脚本长期 0 调用时降级回文字规矩（`downgrade_to_l1`）”反模式，直接建议停用/归档；新沉淀严格遵循 **硬门禁 > 一键脚本 > 极短备忘** 顺序。
- [x] **B+2 · 全盘本机 Skill & `AGENTS.md` 消融体检（3A + 4A · 差异化卖点）**
  - 0-Token 扫描本机全部全局 + 项目级 Skills 与指令文件（`~/.gemini/config/skills`、`~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`AGENTS.md`、`CLAUDE.md`、`.cursor/rules` 等），结合近 30 天跨宿主真实会话日志，精确算出每项资产的「首轮常驻 Token × 30 天实际被 Agent 打开次数」红黑榜。
  - 自动标出 **0 读取僵尸 Skill** 与 **正文里可转为 0-Token 硬门禁的机械条文**；提供零风险两段式操作：外部僵尸 Skill 一键**可逆归档停用/还原**（`~/.vigil/ablation-archive/`，绝不直接 `rm`），项目文档一键**复制预填实测数据的精准消融 Prompt** 贴给项目 Agent 改代码/补测试并删废话。
- [x] **B+3 · 会话维度水位线与换窗审计（5A · 含反事实效果回填）**
  - 基于 M5 `immune_traces`（`category = 'hygiene'`）按 `sessionId` 聚合会话级审计账单：展示每次 `/compact` / 开新窗提醒时的上下文、压缩次数与响应中位数、用户采纳/忽略动作，以及忽略继续跑后是否真的触发延迟恶化或报错（反事实回填），支持列表内一键「标为误报」持续校准阈值。
- [x] **B+4 · 零顶层 Tab 膨胀的设置页原生集成（6A）**
  - 「上下文消融」作为 `经验资产库` 新子 Tab；「会话换窗审计」并入 `省时防浪费` 子视图，零新增顶层 Tab。

---

### Milestone 7（Phase C · 已交付）：原子级飞行黑匣子（Flight Recorder）+ 铁证免疫系统转正
**目标**：让每一次长任务都拥有“可回放、可时间旅行”的物理安全绳；并在黑匣子兜底与 Shadow 指标达标的前提下，开启可选的运行时自动止血。

- **复用现有底座**：`src/adapters/git-ground-truth/wave-checkpoint.ts`、`src/app/daemon/checkpoint-tracker.ts`、`src/app/hooks/unified-hook-pipeline.ts`、`macos/Sources/AgentPulseNotch/State/DeliveryHandoffEngine.swift`
- [x] **C1 · 多锚点零污染黑匣子录制（Multi-Anchor Flight Recorder）**
  - 将现有 `refs/vigil/checkpoints/*` 从“仅波次边界”升级为细粒度关键锚点流：波次开始前 / 上下文压缩前 / 子代理合流前 / 免疫触发前。
  - 每枚快照严格绑定 `FactEvent` 帧区间、树节点状态与轻量 Diff 摘要，维持零仓库污染与自动容量回收。
- [x] **C2 · 时间轴回溯与一键“回滚 + 净身续跑”**
  - 支持在时间轴上逐帧回看「第 N 分钟 · 某子代理偏航前一刻」的代码状态与关键事件。
  - 一键回退代码到选定健康锚点（严格保留“回退前强制先拍安全快照、支持无损撤销回退”机制），并自动生成从该健康节点起跑的**净身新窗交接包**，彻底省去翻几千行记录手工收拾残局。
- [x] **C3 · 铁证免疫规则分级转正（Opt-In Soft Interception）**
  - 仅针对在 Milestone 5 Shadow 阶段验证误报率趋近 0 的规则开放用户可控开关（按规则独立启停、可随时一键切回 Shadow，并支持样本不足时提前试用）：
    1. **`PreToolUse` 死循环自动软拦截**：第 4 次撞同一报错时软拒，并将客观报错指纹 + 上次错误摘要喂回模型强制换思路；
    2. **`Stop` 未验真温和打回**：改动源码零校验想收工时打回一次要求补跑校验（单波严格限流最多 1 次，绝不引发死锁）；
    3. **毁证据 / 失控爆改熔断**：自动先拍安全黑匣子锚点，再冻结该次破坏性写入交由用户裁决。
  - 每次真实拦截同步写入 `Runtime Trace Ledger`，并支持 1 秒一键撤销/放行。

---

### Milestone 8（Phase D · 远期搁置 / 水到渠成）：离座与通宵托管（AFK Guardian）
**定位说明**：**明确放到最后，不在前三个阶段硬啃**。
- **延后原因**：各家 Coding Agent（Antigravity / Claude Code / Codex / Pi / Cursor）的权限审批流、挂起恢复协议与窗口控制差异极大，强行拉齐适配成本极高且易随上游升级破碎；同时，若前三阶段的亮灯精度、免疫止血与黑匣子兜底尚未打磨到极高置信度，盲目做无人值守只会带来噪音与信任透支。
- **远期形态**：待 Phase A–C 彻底成熟后，直接复用现有 `notifier`（`dingtalk-stream-bridge` / `webhook-notifier`）与免疫策略底座，仅做薄层路由（低危按策放行、死循环自动止血、高危熔断冻结并推送手机一键拍板）。

---

## 五、已建成底座归档（v0.1 – v0.2 已交付）

- [x] **Milestone 1 · 六边形 TS 内核 + 离线回放验证**：`domain / ports / adapters / app` 严格依赖红线、`FactEvent` 账本与三层数据隔离、确定性状态机与异常引擎、`NoOpDiagnoserAdapter`、离线回放 CLI。
- [x] **Milestone 2 · L2 旁路语义诊断闸门 + 黄金评估集**：`InterventionGate`、`OpenAI-Compatible` 诊断与反查校验、`GitGroundTruthAdapter`、Golden 回放评估体系（`tests/golden/golden-replay.test.ts` & `distill-replay.test.ts`）。
- [x] **Milestone 3 · 实时 Daemon + Unified Hook Pipeline + 本地 IPC**：文件尾部增量监听、跨宿主同步 `<5ms` 确定性 Hook 管线、零污染 `refs/vigil/checkpoints/*` 波次快照、Unix Domain Socket 实时投影推送。
- [x] **Milestone 4 · macOS 原生刘海伴生壳 + 多 Agent 横向接入**：SwiftUI 灵动岛多级渐进披露、独立 Diff Review 窗口、跨 7 宿主接入（Antigravity / Claude Code / Codex / Pi / Copilot / DSH / Workbuddy）、Session Hygiene v4 健康度体检与净身换窗交接、`mcak` 签名与发版流水线（截至 `v0.2.0`）。

---

## 六、横向待办清单（Backlog / TODO）

- [x] **（性能优化 · 已交付第一阶段）存储与 Daemon 瘦身（`trace.db` & 常驻内存压降）**：
  - 已将 `~/.smartflow/trace.db` 的 `turns_fts` / `invocations_fts` 切换为 FTS5 外部内容表（`content='turns'` / `content='tool_invocations'` + 自动同步触发器），清除 ~106 MB 重复正文存储；写入与存量去重 `exec` 的 `args_json`、`file_mutate` 仅保留路径与多文件结构、单轮 `text_content` 限 6,000 字符，新增 `sf compact [--retain-days 45]`（保留全部 `assets`/`interaction_verdicts`/`harness_adoptions`）与 24h 自动维护及 `auto_vacuum = INCREMENTAL`。实机保留 45 天（1,432 会话）下 `trace.db` 已从 **471.4 MB → 267.8 MB（-43.2%）**。
  - 已优化 7 个宿主尾随器为 256 KB 分块流式回放、节流 Codex/WorkBuddy SQLite 轮询、压缩 `SqliteAssetWorkbenchAdapter` / `SqliteCommandBaselinesAdapter` 查询投影与行数上限，并补齐 `LiveDaemon` `record.facts` 裁剪（600→400）、不活跃会话 LRU 上限（16 条）与启动重复扫描去重。实机 Daemon 物理内存从 **320 MB → 248 MB**、峰值从 **576.7 MB / 444 MB → 343 MB**（后续如需进一步压向 ~100 MB，可推进 `SessionEngine` 历史 `ledger`/`factsById` 滑动窗口归档）。
- [ ] **（低优先级）权限拖拽浮窗精准跳转辅助功能 TCC 列表**：新用户通过「隐私与安全性 → 仍要打开 Vigil」放行后，macOS 13+ 已打开的 `System Settings` 单窗口会吞掉 `?Privacy_Accessibility` 深链参数导致停在原页。后续统一封装 `openAccessibilityPrivacyPane()`（升级至 `com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility`，仅在用户主动点击时 `settingsApp.terminate()` 优雅退出后重开，并延长 `PermissionDragOverlay` 窗口消失宽限期），同时在 `PermissionDragPanelContentView` 补一个「直达列表 ↗」小按钮；启动首次贴窗时先温和 `open` 一次深链（不关闭用户已有窗口）。
