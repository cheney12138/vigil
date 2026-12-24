# Vigil（AgentPulse）产品演进路线图 (Roadmap)

## 一、产品愿景与定位跃迁

- **第一代底座（v0.1 – v0.2.1.1 · 已交付）**：Coding Agent 的 **「桌面心电监护仪 & 应用层安全带」**
  零侵入旁观 7 大宿主执行过程，提供灵动岛低噪注意力路由、跨宿主统一确定性 Hook 门禁、0-Token 交付验真、全工作区零污染 Git 快照与僵尸 Skill 消融体检。
- **下一代跃迁（v0.3 – v1.0 · 战略收敛）**：Coding Agent 的 **「跨宿主运行时安全层与精准监控底座（Universal Runtime Safety Layer）」**
  从「翻各家私有日志 + 字符级正则拦截」跃迁为 **「开放标准协议精准接入（OTLP / ACP）→ AST 语义级防作弊验真 → 操作系统级物理沙箱隔离 → 核心能力双形态分发（macOS 旗舰壳 + 开源 CLI 内核）」**。

> **长期北极星**：单厂商控制台只会看管自己，且永远无法自我监督。Vigil 的不可替代性在于站在所有异构 Coding Agent 之外，做到 **「没有 Vigil 守着，就不敢放手让 AI 并行长跑或开高自治模式」**。

---

## 二、战略边界与冻结红线（2026.12 校准）

为了避免单人产品陷入“重仪表盘膨胀”与“私有适配维护黑洞”，以下边界作为后续版本的硬约束：

1. **核心精力配比（70 / 20 / 10）**：
   - **70% 主航道**：跨宿主注意力路由与审批直达、跨宿主确定性安全门禁与防作弊验真、全工作区零污染 Git 安全绳（含并发冲突保护）与物理沙箱隔离；
   - **20% 轻量副翼**：零配置跨宿主消耗/上下文水位提醒、30 天僵尸 Skill 与 `AGENTS.md` 冗余消融（坚持渐进式披露与场景化轻触发，不做重 BI 报表）；
   - **10% 开放底座**：逐步用行业标准协议替代脆弱逆向。
2. **明确冻结与去耦合清单**：
   - **冻结离线 LLM 经验蒸馏工作台**：不再投入新研发到 `SmartFlow` 离线项目复盘、重型知识库与 L2 旁路 LLM 诊断（仅保留存量稳定运行，严控 UI 曝光，不再占用一级心智）；
   - **停止逆向新的私有数据库与脆弱 AX 切页黑魔法**：不再为长尾私有宿主编写定制 SQLite 爬虫或后台模拟切页点击，新接入统一走标准协议；
   - **剥离个人向业务命名耦合**：将现有 `Multica` 相关能力抽象为通用的 **「无头 / 工单驱动任务上下文（`ExternalTaskContext`）」**，保留无头后台守护能力的同时让开源内核彻底去业务化。

---

## 三、不可逾越的演进铁律：Trace-First（可追溯优先）

为了杜绝“告警失误导致噪音”或“自动打回误伤体感”，所有运行时监控与免疫能力必须严格遵守三条铁律：

1. **零盲动（Zero Blind Action）**：每一次亮灯、影子预判、软拦截或回滚，都必须附带可审计的确定性 `Trace`（关联 `FactEvent` ID 列表、触发阈值与实测值、前后状态差异），严禁黑盒拍脑袋。
2. **三阶信任阶梯（Trust Ladder）**：任何免疫规则绝不一步到位直接拦截，必须按顺序毕业：
   - **L0 精准亮灯**：高信噪比、低误报告警，进入 Golden 离线回放集锁死回归；
   - **L1 影子演练（Shadow / Dry-Run）**：后台只记录“若开启拦截，我会在此刻阻断”，并自动追踪事后反事实结果（未拦截后是否真的继续报错/空转），用真实数据验证误判率趋近 0；
   - **L2 铁证软拦截（Opt-In Soft Interception）**：仅对物理事实 100% 确定、且 Shadow 达标的规则开放独立开关，默认可一键退回。
3. **零污染兜底（Zero-Pollution Safety Net）**：所有高危或免疫介入动作前，自动锚定零污染私有 Git Tree 快照（`refs/vigil/checkpoints/*`，绝不污染用户 `.git/index`、`HEAD` 与 `git log`），确保永远可无损退回前一秒。

---

## 四、三位一体闭环护城河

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

## 五、演进里程碑路线（M5–M7 已交付 → M8–M11 下一代安全层）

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

### Milestone 8（v0.2.2 · 收口减法与实机验证）：极简 UI 瘦身 + 14 天影子免疫转正 + 无头任务去耦合
**目标**：先做狠减法、稳住现有内核，不急于堆砌新面板；用真实 14 天影子账本跑通零误报免疫转正闭环。

- [x] **8.1 设置面板信息架构大瘦身（7 Tab → 4 直觉分区）**
  - 移除重型浏览器前进/后退历史栏等过度设计，收拢为「灵动岛与提醒 / 安全与防浪费拦截 / 省时与规则清理 / 工具与运行」4 个直觉分区与底栏「关于与卸载」；合并重复报错护栏、压平双层 Tab、补齐全部可点击说明气泡、已冻结的离线经验复盘工作台退居次级折叠入口。
- [ ] **8.2 14 天实机影子账本验收与免疫转正**（代码收口已完成，14 天自然实机观察中）
  - 已完成 `shadow_loop_breaker` 2-tier 双轨合并默认转正与 `shadow_unverified_stop` 60 秒过早定性 `inconclusive` 缺陷修复（延长至 30 分钟）；后续随日常多宿主开发持续沉淀 `unverified_stop_gate`、`evidence_tamper_guard` 近零误报样本并验收平稳转正体验。
- [x] **8.3 无头任务接口通用化（去 Multica 硬编码）**
  - 在领域层与端口层提炼完全平台无关的 `ExternalTaskContext`、`ExternalTaskProviderParser` 与 `ExternalTaskResolverPort`（`src/domain/` 与 `src/ports/` 实现 0 处 `Multica` 硬编码并由单测守卫锁死）；`Multica` 下沉为可选薄适配器（`src/adapters/multica/provider.ts` + `issue-resolver.ts` + `multica-bridge.ts`，支持 `VIGIL_DISABLE_MULTICA_ADAPTER=1` 关闭），macOS 客户端支持新旧协议双键解码、动态平台文案与外部任务评论 `⌘V` 图片附件透传。

---

### Milestone 9（v0.3 · 精准监控底座升级）：开放协议接入层（Local OTLP + ACP）
**目标**：从“翻各家私有数据库与日志尾随”升级为“官方标准协议主动投递”，实现极低功耗、永不因宿主改表结构而失效的精准实时监控。

- **复用现有契约**：`docs/OTEL_EVENT_CONTRACT.md`、`src/adapters/shared/adapter-health.ts`、`src/app/hooks/unified-hook-pipeline.ts`
- [x] **9.1 本地 Loopback OTLP 接收器（`127.0.0.1:12138`）**
  - 在 Vigil Daemon 内置零云端、纯本机的 OTLP/HTTP (`gen_ai.*`) 接收器（支持 JSON 与 gzip+Protobuf，默认端口 `12138`），直接承接 Claude Code、Codex CLI 及所有 OTel 合规 Agent 的原生实时遥测并自动映射为标准 `FactEvent`（含 privacy-redacted 文本脱敏防误报归因）。
  - 提供设置页长尾工具一键接入与健康探测，与同步 `PreToolUse` Hook 明确分工：**OTLP 负责稳态精准监控，Hook 负责毫秒级同步拦截**（已完成 L1 协议 + L2 实机 `mc --code` 联调与双通道零重复会话验收）。
- [ ] **9.2 ACP（Agent Client Protocol）代理层预研与适配**（已完成 2026 生态深度调研，暂缓直建代理）
  - 调研结论：当前 ACP 生态呈现强烈客户端不对称（仅 Zed / JetBrains / Neovim 原生），且协议权限响应尚缺 `reason` 字段、与原生 Hook 存在三路重复采集隐患；待上游协议成熟或长尾需求明确时再按轻量旁路 `vigil-acp-tap` 形态落地。

---

### Milestone 10（v0.4 · 已交付 · 语义级防作弊与契约验真）：0-LLM Semantic Verification Oracle
**目标**：超越“只看命令退出码与文本正则”，识破前沿推理模型的隐蔽作弊（Reward Hacking）与多 Agent 并行语义冲突。

- [x] **10.1 AST 级测试防篡改与断言削弱检测（0-LLM）**
  - 结合 `git diff`（`HEAD` vs 工作区）与 TypeScript Compiler API 内存 AST（以及 Swift / Python / Java / Go 纯领域结构分析器），精准识别强→弱断言降级（如 `toBe(128.5)` → `toBeDefined()`）、新增恒真断言、删减核心测试用例、测试内提前 `return` / 空 `catch` 短路及自 Mock 绕过被测模块，直接汇聚至 `SilentRiskReport` 与交付回执并给出可一键复制的修复指令。
- [x] **10.2 跨 Worktree / 跨 Agent 接口契约冲突雷达**
  - 在原有“同文件写冲突”之上升级为导出符号与接口签名级比对（支持 TS/JS AST + Swift/Python 导出签名提取）：当一方删除导出符号、增加函数必填参数、删减参数个数或删除/必选化接口字段，而另一并发分支/同仓并发 Agent 在**不同文件**中仍按旧契约调用时，在合并前通过灵动岛 `ContractConflictBanner` 即时预警并提供一键「复制同步」。

---

### Milestone 11（v0.5 · 战略聚焦）：钉钉 Stream 零门槛双向守护 + 同核轻量开源 CLI 外放
**目标**：彻底告别无交互价值的只读 Webhook，把手机端远程守护打磨成「15 秒零配置共享机器人 + 4 大高信噪比场景固定按钮直接干预本机」；并把六边形确定性内核拆壳外放为 5 秒可上手的轻量开源 CLI，放大底层能力杠杆。

- [ ] **11.1 钉钉 Stream 零门槛双向守护与场景化固定按钮干预**（详见 `docs/PRD_M11.md` & `docs/TASKS_M11_1.md`）
  - **清理旧包袱**：彻底移除无用、简陋的只读 Webhook（飞书/企微/钉钉自定义群 Webhook）配置与出站代码，钉钉统一收敛为 Stream 双向互动卡片。
  - **共享机器人免配置接入（Relay + 双模式）**：云端极轻无状态 Relay 单点连钉钉 Stream（仅占 1~2 条连接，不受 50 连接上限限制），本机 Daemon 通过 WSS 连 Relay；新用户「扫码进免费守护组织 → 给机器人发 6 位配对码」15 秒完成绑定，0 开发者后台操作、0 密钥暴露；同时保留「自带机器人直连」模式给重度/隐私用户。
  - **单模板 4 场景 × 2~3 固定按钮闭环**：仅推送真正需要拍板或止血的 4 类事件（命令卡死阻塞 / 红灯告警与跨 Agent 冲突 / 审批挂起 / 长任务翻车或 M10 隐蔽作弊），用 1 张万能互动卡片模板动态渲染 2~3 个固定动作按钮，点击后 1.2s 内原地刷新终态并与桌面灵动岛双端消卡。
  - **补齐本机物理执行面**：基于 `process-probe` 锁定的精确子进程 `pid` 实现安全白名单 **`SIGINT → SIGTERM` 精准中断卡死命令**（全 7 宿主 + OTLP 通用），并联动固定模板 `soft_inject` 止损注入、`hard_brake` 急停与零污染 Git 黑匣子一键撤回。
- [ ] **11.2 同核轻量开源 CLI 外放（`vigil guard` / `vigil snap` / `vigil ablate`）**（详见 `docs/PRD_M11.md` & `docs/TASKS_M11_2.md`）
  - 不新增重复功能，将稳定后的六边形确定性内核拆出零 GUI、支持 `npx` 5 秒上手的开源命令行入口，覆盖 Linux / CI 与跨工具开发者，与 macOS 灵动岛旗舰客户端形成自然漏斗。

---

### Milestone 12（v0.6 – v1.0 · OS 级安全深化）：沙箱越狱治理 & 凭证代换隔离容器
**目标**：不与 Antigravity / Claude Code / Codex 已内置的 macOS Seatbelt (`sandbox-exec`) 重复造轮子，而是面向重度高自治/通宵长跑场景，补齐宿主原生沙箱的三大盲区（越狱提权失控、工作区内部防毁坏、密钥明文暴露）。

- [ ] **12.1 跨宿主沙箱越狱治理 + 无沙箱宿主轻量兜底**
  - **接管提权盲区**：针对 AGY (`BypassSandbox`)、Claude (`dangerouslyDisableSandbox`)、Codex (`require_escalated`) 频繁因工具链缓存/签名报错而请求“整条命令全裸提权”的痛点，在提权放行前自动拍零污染 Git 快照并高亮越权风险；
  - **补齐无沙箱宿主**：仅为 Pi / 自定义无头 CLI 等无内置沙箱的 Agent 提供可选的轻量 macOS Seatbelt 封装。
- [ ] **12.2 无人值守隔离容器 & 凭证代换代理（Container + Credential Proxy）**
  - 面向通宵长任务与高风险批量改造，将独立 `git worktree` 挂载进轻量隔离容器，并通过本机凭证代换代理在出站白名单域名最后一跳注入真实 Token，解决 Seatbelt 无法阻挡明文环境变量泄露的短板。

---

### 远期形态（水到渠成）：高置信度离座与通宵托管（AFK Guardian）
- **前提条件**：在 M11（手机端零门槛双向止血 + 开源 CLI）与 M12（OS 级物理沙箱与凭证隔离）合龙后，依托物理沙箱兜底 blast radius，真正实现放手通宵长跑。

---

## 六、早期底座与补丁归档（v0.1 – v0.2.1.1）

- [x] **Milestone 1 · 六边形 TS 内核 + 离线回放验证**：`domain / ports / adapters / app` 严格依赖红线、`FactEvent` 账本与三层数据隔离、确定性状态机与异常引擎、`NoOpDiagnoserAdapter`、离线回放 CLI。
- [x] **Milestone 2 · L2 旁路语义诊断闸门 + 黄金评估集**：`InterventionGate`、`OpenAI-Compatible` 诊断与反查校验、`GitGroundTruthAdapter`、Golden 回放评估体系（`tests/golden/golden-replay.test.ts` & `distill-replay.test.ts`）。
- [x] **Milestone 3 · 实时 Daemon + Unified Hook Pipeline + 本地 IPC**：文件尾部增量监听、跨宿主同步 `<5ms` 确定性 Hook 管线、零污染 `refs/vigil/checkpoints/*` 波次快照、Unix Domain Socket 实时投影推送。
- [x] **Milestone 4 · macOS 原生刘海伴生壳 + 多 Agent 横向接入**：SwiftUI 灵动岛多级渐进披露、独立 Diff Review 窗口、跨 7 宿主接入（Antigravity / Claude Code / Codex / Pi / Copilot / DSH / Workbuddy）、Session Hygiene v4 健康度体检与净身换窗交接、`mcak` 签名与发版流水线（截至 `v0.2.0`）。
- [x] **v0.2.1.1 · 体验降噪、并发安全绳与瘦身加固**：全屏自动隐藏默认开启并补全刘海屏原生全屏检测、设置页降噪与单一下拉范围选择器、多锚点快照防大产物膨胀 + 并发同伴回滚保护、`adapterHealth` 静默失明自检、`SessionEngine` 有界滑窗与 7 宿主动态退避、M7 影子词法/指纹校准。

---

## 七、横向待办清单（Backlog / TODO）

- [x] **（高优先级 · 已交付）清单完备性闸门（Checklist Completion Gate：防漏任务 & 插话打断自动打回）**（详见 `docs/PRD_CHECKLIST_GATE.md`）：
  - **痛点**：长任务拆出多步清单（如 7 项任务）后，中途被用户插话/纠偏打断，或模型偷懒/忘记继续推进，导致仅完成部分步骤（例如 `6/7`，某项停在 `pending`/`skipped` 或被悄悄从清单删掉）就直接收工汇报“已完成”，极易演变为线上漏改开发事故。
  - **核心机制（0-Token 确定性闭环）**：
    1. **高水位任务清单账本（High-Water Checklist Ledger）**：在领域层跨 turn 持久化追踪本波所有声明过的 task（含跨工具来源的 `update_steps` / `TodoWrite` / `update_plan`），不仅识别 `pending` / `in_progress` / `failed` 与未经人工确认的 `skipped`，还识别**被插话打断后从清单悄悄蒸发/丢弃的历史条目**；
    2. **每项任务显式确认标志（Per-Task Confirmation Flag）**：每项 task 须收敛到 `done` 或经用户显式勾选/批注 `waived / confirmed_skip`，否则视为未结案；
    3. **`Stop` Hook 自动打回（Auto-Reject Gate）**：在 Claude Code / Codex / Pi（含 Multica 无头任务）的 `Stop` 钩子命中未结案清单时自动 `stop_block` 打回（单波严格限流最多 1–2 次防止死循环），向模型回传精准缺失清单列表要求补齐或显式说明；无原生 `Stop` 拦截能力的宿主（如 Antigravity）在灵动岛交付回执与微展强标红告警，并提供一键「复制漏项追问」与「人工豁免结案」按钮；
    4. **Trace 审计 & 灰度开关**：遵循 Trace-First 铁律，所有打回记录落盘 `immune_traces`，默认支持按规则开关与一键豁免。
- [x] **（已交付 Phase 1）灵动岛旁路 `/btw` 轻量问答（Side-Channel Ask）**（详见 `docs/PRD_BTW_SIDE_ASK.md` & `docs/TASKS_BTW_SIDE_ASK.md`）：
  - 基于纯领域零污染打包（`src/domain/btw-context.ts`，`<= 8,000 chars` + 凭证脱敏）、3 协议 SSE 流式直连与免配发现通道（`resolveActiveBtwEndpoint()` + `btw_side_ask` 用量审计）、独立只读 IPC（`btw_ask` / `btw_ask_chunk` / `btw_ask_result` / `btw_ask_cancel`）及灵动岛底栏 `/btw` 原地模式切换与阅后即焚浮条（单波最多 3 轮内存追问、已结束卡片轻按钮按需展开、无凭证复制上下文降级）。
- [x] **（性能优化 · 已交付第一阶段）存储与 Daemon 瘦身（`trace.db` & 常驻内存压降）**：
  - 已将 `~/.smartflow/trace.db` 的 `turns_fts` / `invocations_fts` 切换为 FTS5 外部内容表（`content='turns'` / `content='tool_invocations'` + 自动同步触发器），清除 ~106 MB 重复正文存储；写入与存量去重 `exec` 的 `args_json`、`file_mutate` 仅保留路径与多文件结构、单轮 `text_content` 限 6,000 字符，新增 `sf compact [--retain-days 45]`（保留全部 `assets`/`interaction_verdicts`/`harness_adoptions`）与 24h 自动维护及 `auto_vacuum = INCREMENTAL`。实机保留 45 天（1,432 会话）下 `trace.db` 已从 **471.4 MB → 267.8 MB（-43.2%）**。
  - 已优化 7 个宿主尾随器为 256 KB 分块流式回放、节流 Codex/WorkBuddy SQLite 轮询、压缩 `SqliteAssetWorkbenchAdapter` / `SqliteCommandBaselinesAdapter` 查询投影与行数上限，并补齐 `LiveDaemon` `record.facts` 裁剪（600→400）、不活跃会话 LRU 上限（16 条）与启动重复扫描去重。实机 Daemon 物理内存从 **320 MB → 248 MB**、峰值从 **576.7 MB / 444 MB → 343 MB**（后续如需进一步压向 ~100 MB，可推进 `SessionEngine` 历史 `ledger`/`factsById` 滑动窗口归档）。
- [ ] **（低优先级）权限拖拽浮窗精准跳转辅助功能 TCC 列表**：新用户通过「隐私与安全性 → 仍要打开 Vigil」放行后，macOS 13+ 已打开的 `System Settings` 单窗口会吞掉 `?Privacy_Accessibility` 深链参数导致停在原页。后续统一封装 `openAccessibilityPrivacyPane()`（升级至 `com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility`，仅在用户主动点击时 `settingsApp.terminate()` 优雅退出后重开，并延长 `PermissionDragOverlay` 窗口消失宽限期），同时在 `PermissionDragPanelContentView` 补一个「直达列表 ↗」小按钮；启动首次贴窗时先温和 `open` 一次深链（不关闭用户已有窗口）。
