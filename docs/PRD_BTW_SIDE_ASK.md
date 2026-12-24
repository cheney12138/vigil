# 灵动岛旁路 `/btw` 轻量问答（Side-Channel Ask）产品需求文档（PRD）

> **对应路线图**：[ROADMAP.md](./ROADMAP.md) 第七章「灵动岛旁路 `/btw` 轻量问答（Side-Channel Ask）」  
> **状态**：Phase 1 已交付（已锁定决策 `1A` / `2A` / `3A` / `4A` / `5A`，见 [TASKS_BTW_SIDE_ASK.md](./TASKS_BTW_SIDE_ASK.md)）  
> **核心定位**：零污染、零打断、跨 7 宿主的波次内临时只读旁路问答，严格遵循 Vigil **六边形架构**、**三层数据隔离** 与 **免配优先 + 优雅降级** 原则。

---

## 一、背景与痛点诊断

### 1.1 真实使用场景
长周期多步骤编码任务运行中，开发者经常冒出“只想花 3 秒搞明白、完全不想打断主线程”的轻量疑问：
1. **想查进度与决策原因**：“刚才那几轮改了哪些文件？”“为什么它选了方案 A 没改 `utils.ts`？”“现在清单漏了哪一项？”
2. **想看懂报错与目录结构**：“刚才测试挂掉的那个报错是什么含义？”“这个目录里的 `context-packer.ts` 是干嘛的？”
3. **不敢向主 Agent 随口发问**：
   - 主 Agent 正在跑工具（编译、测试、批量改码），插话会打断当前执行节奏；
   - 把一次性闲聊塞进主会话上下文窗口，不仅永久污染推理注意力，还会拉低 Prompt Cache 命中率、增加长窗口单轮开销；
   - 切去新开终端/新对话重讲当前波次背景，认知切换成本远高于问题本身。
4. **外部任务卡片怕误发公开评论**：在 Multica / Linear 等已结束的外部任务卡片下，底栏默认是「写评论追问或返工要求…」并附带琥珀色警示“发送后将公开发表到评论区并触发 AI 重跑”。用户只想私下确认一句波次细节，却没有安全、不对外发帖的只读提问入口。

### 1.2 现有代码底座与精确缺口
基于当前仓库盘点，Vigil 已经备齐了绝大多数基础组件，距离完整闭环只差 4 处精准补齐：

- **底座 1 · 零配置模型发现与审计账本已就绪（无流式、无 `/btw` 分类）**：
  - `src/adapters/diagnoser/llm-config-manager.ts`（`LlmConfigManager`）已实现 5 大只读免配发现源：`~/.pi/agent/models.json`、`~/.claude/settings.json`、`~/.codex/config.toml`、`~/.cc-switch/cc-switch.db`（只读 SQLite 代理与 provider 表，最多去重 24 条）及环境变量（`AGENT_PULSE_LLM_*` / `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`），外加 `~/.vigil/models.json` + `~/.vigil/secrets.json`（`0600`）自定义配置；
  - `src/domain/llm-config.ts` 已定义 3 套线协议（`openai-completions` / `openai-responses` / `anthropic-messages`）与脱敏快照 `LlmConfigSnapshot`（永不泄露明文 `apiKey`），macOS 端已通过 `store.llmConfig` 实时同步所有 `profiles`（含 `hasApiKey`）；
  - `src/adapters/diagnoser/usage-ledger.ts`（`JsonlUsageLedger`）提供 append-only 用量与缓存审计，支持通过 `KNOWN_REASON_MAP` 扩展新的调用分类；
  - **缺口**：`src/adapters/diagnoser/llm-http-client.ts` 的 `callLlmCompletion` 目前仅支持非流式 JSON（`await response.text()` + `JSON.parse`）；`src/app/daemon/l2-coordinator.ts` 中的实时旁路 AI 诊断已退役为 no-op；`createDaemonLlmConfigManager`（`src/app/cli.ts:1656`）在无显式 CLI 覆写时默认 `enabled: false`。
- **底座 2 · 内存态波次上下文丰厚，且已有确定性压缩先例**：
  - `SessionRecord`（`src/app/daemon/session-helpers.ts:60`）与 `WorkWave`（`src/domain/types.ts:1192`）在内存中直接持有 `title`、`summary`、`decisionNote`、`userPrompt`、`touchedFiles`、`inspectedFiles`、`microSteps`、`timeline`、`codeChanges`、`planSteps`、`checklistAudit`、`deliveryReceipt`、`activeGuardrail`、`stopAttribution`、`alerts`、`historicalTrap`、`externalTask` 等完整结构化信息；
  - `src/adapters/diagnoser/context-packer.ts` 已有 `MAX_USER_PROMPT_CHARS = 6000` 的确定性事实压缩与脱敏模式，可直接作为参考；
  - **缺口**：尚无纯领域 `src/domain/btw-context.ts` 模块，缺少专门面向“回答用户即时提问”的上下文打包器、0 工具系统约束提示词与临时多轮会话数据结构。
- **底座 3 · 灵动岛底部命令槽已为 `/btw` 预留接口，防折叠钩子齐全**：
  - `macos/Sources/AgentPulseNotch/Views/WaveCardView.swift:5122` 已预留 `dockLeadingModeSlot(systemName:isActive:)`（注释明确写明“后续 `/btw` 模式切换可直接在此原地扩展”），`pinnedBottomCommandDock`（L5159–5166）常驻在卡片底缘且不被 Zone 3 `ScrollView`（`evidenceMaxScrollHeight = 240`）挤掉；
  - `NotchPanelController.shouldHoldExpanded()`（L1089–1099）与 `PulseStore`（L373–388、L1892–1906）已提供 `setInlineInputActive(id:active:)` 与 `setReadingOverlayActive(_:id:)` 联动机制，确保输入与阅读期间鼠标移出不误收起；
  - **缺口**：`pinnedBottomCommandDock` 目前仅在 `(wave.isRunning || isStalled) && wave.supportsLiveSteering` 或 `shouldShowSettledExternalTaskReworkTrigger` 成立时渲染——**已结束的本地交互波次与不支持纠偏的运行中波次目前没有底栏入口**；且缺乏锚定浮条展示区、流式渲染与 `/btw` 专用 IPC 契约。
- **底座 4 · 纠偏与评论通道已明确边界，不可复用写入**：
  - `src/app/live-daemon.ts:5354` 的 `applyHeadlessSteeringDirective` 会写 `~/.agentpulse/steering/`、向 SmartFlow `trace.db` 写入 `manual_interrupt` 并触发语义复盘刷新；
  - `orchestrator_post_comment`（`src/adapters/orchestrator/multica-bridge.ts`）会公开发表评论到外部工单并触发 AI 重跑；
  - **缺口**：`/btw` 必须拥有独立的只读 IPC 协议与执行协调器，绝不能复用上述两条写入链路。

---

## 二、产品目标与非目标

### 2.1 产品目标（Must Have）
1. **零污染（Zero Context Pollution）**：`/btw` 问答绝不进入主 Agent 对话历史、不打扰主会话 KV Prompt Cache、不写 `steering/` 文件、不记录 SmartFlow `manual_interrupt`、不覆写任何 Layer 1/2 状态。
2. **零打断（Zero Interruption）**：主 Agent 执行工具期间可随时提问并流式阅读答案；不抢占运行态、不中断工具调用、不向外部工单发评论。
3. **跨 7 宿主统一体验**：无论当前卡片是 Antigravity、Claude Code、Codex、Pi、Copilot、DSH 还是 WorkBuddy（含 Multica / Linear 外部任务卡片），`/btw` 入口位置、快捷键、回答浮条与降级行为完全一致。
4. **免配优先 + 优雅降级**：默认直接复用本机已自动发现的模型渠道，无需用户专门为 `/btw` 重填 API Key；本机无任何可用凭证时（例如纯 OAuth 登录且无本地代理），不报错卡死，平滑降级为「一键复制带当前上下文的提问」+「前往模型设置 ↗」。
5. **580×540pt 克制视觉与阅后即焚**：严格适配灵动岛固定宽 `580pt`（卡片内容可用宽 `548pt`、内行 `528pt`）、最大高 `540pt` 的物理边界；回答以紧凑锚定浮条呈现，点 `×` / `Esc` 或切换波次即焚，不堆积成重型聊天面板。
6. **隐私脱敏与用量可审计**：发往外部模型前强制脱敏凭证/密钥；每次调用接入 `JsonlUsageLedger`（新增 `reason: 'btw_side_ask'`），费用与缓存命中在现有「消耗与模型审计」中透明可查。

### 2.2 明确边界对比（避免心智混淆）

| 维度 | 旁路 `/btw` 问答（本 PRD） | 插话纠偏（`soft_inject`） | 外部任务评论（`orchestrator_post_comment`） | 离线 L2 诊断（已冻结） |
| :--- | :--- | :--- | :--- | :--- |
| **目的** | 用户临时理解现状、报错、决策原因 | 改变正在执行的 Agent 轨迹与要求 | 在外部工单公开追问或触发 AI 重跑 | 后台自动对异常/片段写诊断结论 |
| **是否打断/影响主 Agent** | **否（完全只读旁路）** | 是（下次调工具 / `PreInvocation` 注入） | 是（发表公开评论并可能拉起新任务） | 否（已退为 no-op，不再自动触发） |
| **持久化位置** | 仅内存临时态，不落盘对话历史 | `~/.agentpulse/steering/` + SmartFlow `manual_interrupt` | 外部平台（Multica / Linear）评论区 | Layer 3 `SemanticAnnotation` |
| **调用时机** | 用户主动输入/点击触发 | 用户主动发送 | 用户主动确认发送 | 历史自动触发（已冻结） |
| **视觉主色调** | **`PulsePalette.violet`（柔雾淡紫）** +「仅旁路 · 不打断任务」 | `PulsePalette.sky`（空气冰蓝） | `PulsePalette.sky` + **琥珀公开警示** | — |
| **工具调用权限** | **0 工具（纯问答）** | 主 Agent 完整工具链 | 外部重跑 Agent 完整工具链 | 0 工具 |

### 2.3 明确非目标（Out of Scope）
- **不做多工具代理执行**：`/btw` 不会替用户执行 Shell 命令、改文件、跑测试或代发 Git 操作（需要执行动作时，可通过「转成纠偏指令」预填回主输入框，由用户确认发送）。
- **不覆写 Layer 1/2 状态**：`/btw` 产出属于临时只读辅助信息，绝不修改 `FactEvent`、`SessionProjection`、`WorkWave`、`ChecklistLedger` 或 `RuleAlert`。
- **不新增设置页顶层 Tab**：不引入独立 `/btw` 设置页；模型来源复用「工具与运行 → 模型配置」，用量审计复用「消耗与模型审计」。
- **不逆向或绕过宿主私有 OAuth**：严禁读取私有 Keychain、Antigravity 内部鉴权端点或未公开的 IDE RPC 接口来获取调用额度。
- **不做跨会话长期聊天记录同步 / RAG 知识库**：定位是“波次内 3 秒看懂的阅后即焚便签”，而非常驻第二个 ChatGPT 侧边栏。

---

## 三、核心架构与执行通道评估

### 3.1 总体架构图

```mermaid
flowchart LR
  subgraph UI["macOS 灵动岛 (580×540pt)"]
    Dock["WaveCardView 底栏\ndockLeadingModeSlot + /btw 输入"]
    Strip["Anchored Ephemeral Strip\n有界 ScrollView (160-180pt) + 流式文本"]
    Focus["PulseStore 防折叠联动\ninlineInputActive + readingOverlayActive"]
  end

  subgraph IPC["Unix Socket IPC"]
    Req["btw_ask / btw_ask_cancel"]
    Res["btw_ask_chunk / btw_ask_result"]
  end

  subgraph Daemon["Vigil Daemon (src/app/)"]
    Coord["BtwCoordinator\n限流 / AbortController / 临时多轮栈"]
    Ledger["JsonlUsageLedger\nreason: btw_side_ask"]
    Enrich["BtwRepoEnricherPort (可选只读)\ngit diff --stat / 有界片段"]
  end

  subgraph Domain["纯领域内核 (0 Node I/O)"]
    Ctx["src/domain/btw-context.ts\n打包 + 预算裁剪 + 敏感信息脱敏"]
  end

  subgraph Backends["3 级执行通道梯队"]
    ChA["通道 A (主推)\nLlmConfigManager 免配直连\n零工具 HTTP + SSE"]
    ChB["通道 B (可选 Phase 2)\n宿主只读无工具 CLI\nclaude -p / codex exec / pi --print"]
    ChC["通道 C (保底优雅降级)\n一键复制带上下文提问\n+ 前往模型设置"]
  end

  Dock --> Focus
  Dock --> Req
  Req --> Coord
  Coord --> Ctx
  Coord -.->|"按需且严格只读"| Enrich
  Enrich -.-> Ctx
  Coord --> ChA
  Coord -.->|"无 HTTP 凭证且用户开启"| ChB
  Coord -.->|"无可用通道"| ChC
  ChA --> Ledger
  ChA --> Res
  ChB -.-> Res
  ChC -.-> Res
  Res --> Strip
```

### 3.2 三种执行通道深度对比

针对 Roadmap 重点关注的「尽量不额外配置独立 LLM Key」与「异构宿主统一体验」，对比如下 3 级执行通道：

| 评估维度 | 通道 A（主推）：`LlmConfigManager` 免配直连零工具 HTTP | 通道 B（可选 Phase 2）：宿主原生只读无工具 CLI 子进程 | 通道 C（保底）：优雅降级为复制上下文提问 |
| :--- | :--- | :--- | :--- |
| **实现原理** | 复用已有的 5 大免配发现源 + 自定义配置，直连 `openai-completions` / `openai-responses` / `anthropic-messages`，**0 工具定义**，可选 SSE 流式 | 按需 spawn 宿主原生无工具命令（如 `claude -p --tools "" --no-session-persistence`），不碰私有 OAuth 文件 | 仍由 `btw-context.ts` 完成打包与脱敏，返回完整提问文本，UI 一键复制并引导 `requestOpenSettings` |
| **首字延迟（TTFT）** | **快（0.4–1.5s）**，常驻 Daemon 直连 HTTP，无进程冷启动 | **慢（2–5s）**，需拉起 Node/CLI 进程并初始化配置与认证 | **即时（<10ms）**，纯本地内存打包 |
| **零配置覆盖面** | **高**：覆盖 Pi / Claude Settings / Codex Config / cc-switch（含本地代理）/ 环境变量 / 自定义 Key | **窄且不对称**：仅覆盖 Claude Code / Codex / Pi（纯 OAuth 登录无 API Key 用户）；**不含** AGY / Copilot / DSH / WorkBuddy | **100%**，任何宿主、任何离线/断网/未登录场景皆可用 |
| **Prompt Cache 命中** | 不命中主 Agent 窗口 KV Cache，但仅发送 `<= 8,000 chars`（约 1.5k–2.5k tokens）紧凑摘要，单次成本极低（尤其命中本地/Flash 模型时） | 同理无法共享主 Agent 正在跑的进程内 KV Cache（且 `--no-session-persistence` 避免污染历史），CLI 系统提示词底座反而更重 | 0 成本 |
| **安全与隔离红线** | **最优**：物理 0 工具、纯文本输出、全链路 secret 脱敏、`AbortController` 随时取消、费用全入 `JsonlUsageLedger` | **中风险**：需逐宿主锁定禁工具参数（防止误读写文件/触发 MCP/写会话文件）；不同 CLI 版本 flag 易漂移，且难准确计量 token | **最优**：无任何外发网络调用，用户完全掌控粘贴去向 |
| **维护成本** | **低**：3 协议共用统一适配器与单测，与 7 宿主解耦 | **高**：需持续跟踪各家 CLI 版本参数变化与子进程僵尸回收 | **极低**：复用同一份 `BtwContextPack` |

#### 执行渠道解析策略（关于 `llm.enabled` 总开关的关键说明）
- 当前 `createDaemonLlmConfigManager`（`src/app/cli.ts:1656`）在用户未传 CLI 覆写参数时默认 `enabled: false`——这是因为 `llm.enabled` 历史上是**后台自动 L2 诊断**的防误花钱总开关。
- 而 `/btw` 是**用户每次显式主动敲下才触发**的轻量问答，且本机往往已经存在 `pi-models-json`、`claude-settings`、`codex-config`、`cc-switch` 或环境变量等可用渠道。
- **本 PRD 推荐策略（详见第八章决策 #5）**：即使 `llm.enabled == false`，只要用户主动发起 `/btw` 且 `LlmConfigManager` 已发现有效凭证（`hasApiKey == true` 或无鉴权本地代理），允许按优先级自动直连（推荐优先复用 `activeDiagnosis` / `activeAssetReview`，其次遵循现有 `resolveActiveDiagnosis` 优先级：显式绑定 → 自定义 `vigil-config` → 环境变量 → 偏向 `flash`/本地代理的 Pi profile → `claude-settings` → `codex-config` → `cc-switch`），并在回答浮条角标诚实标注来源（如 `via Pi 自动发现 · deepseek-chat`）。
- 严格遵循安全红线：**绝不**新增对 `~/.gemini`、Claude OAuth Keychain 或 Antigravity 私有内部接口的逆向探测。

---

## 四、纯领域上下文打包与安全脱敏（`src/domain/btw-context.ts` · 0 Node I/O）

### 4.1 架构与三层数据隔离红线
1. **零 Node I/O**：`src/domain/btw-context.ts` 位于纯领域内核，严禁 import `node:*`、`src/ports/**`、`src/adapters/**`、`src/app/**`（通过 `npm run check:purity` 强校验）。
2. **三层隔离**：`/btw` 输出视为临时只读 Layer 3 辅助答复，严禁写入或修改 `FactEvent`（Layer 1）、`SessionProjection` / `WorkWave` / `ChecklistLedger` / `RuleAlert`（Layer 2），严禁写入 `steering/` 或 SmartFlow `manual_interrupt`。
3. **只读可选增强端口**：若用户问及“刚才改了哪几行”，Daemon 可通过可选端口 `BtwRepoEnricherPort`（位于 `src/ports/`）执行严格受限的只读 `git diff --stat` 或 `touchedFiles` 片段摘录（超时 `<= 800ms`、单片段 `<= 600 chars`、总量 `<= 1,500 chars`），再交给纯领域 `buildBtwContextPack` 脱敏与预算装配。Phase 1 默认仅用纯内存态（`<1ms`），零磁盘/子进程延迟。

### 4.2 核心数据结构

```ts
export interface BtwEphemeralTurn {
  readonly question: string;
  readonly answer: string;
  readonly createdAt: number;
  readonly modelLabel?: string;
}

export interface BtwContextPack {
  readonly waveId: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly statusSummary: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly estimatedChars: number;
  readonly includedSections: readonly string[];
  readonly truncated: boolean;
  readonly redactedCount: number;
}

export interface BtwAskRequest {
  readonly requestId: string;
  readonly waveId: string;
  readonly sessionId: string;
  readonly question: string;
  readonly history?: readonly BtwEphemeralTurn[];
  readonly includeRepoStat?: boolean;
}

export type BtwAskErrorCode =
  | 'no_credentials'
  | 'llm_disabled_by_policy'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'auth_failed'
  | 'quota_or_upstream'
  | 'wave_not_found'
  | 'empty_question';

export interface BtwAskResult {
  readonly requestId: string;
  readonly waveId: string;
  readonly ok: boolean;
  readonly answer?: string;
  readonly channel?: 'http_direct' | 'host_cli_readonly' | 'copy_fallback';
  readonly modelLabel?: string;
  readonly source?: string;
  readonly latencyMs?: number;
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cacheHitTokens?: number;
  };
  readonly errorCode?: BtwAskErrorCode;
  readonly userMessage?: string;
  readonly fallbackPrompt?: string; // 无可用渠道时供「一键复制带上下文的提问」使用
}
```

### 4.3 分层上下文预算分配（总上限 `<= 8,000 chars`）

借鉴 `src/adapters/diagnoser/context-packer.ts`（`MAX_USER_PROMPT_CHARS = 6000`）的确定性压缩方式，按信息价值从高到低分配预算，超限按低优先级段落逐级裁剪，绝不静默丢弃用户问题：

| 优先级 | 段落 | 字符预算 | 内存来源（`WorkWave` / `SessionRecord`） |
| :--- | :--- | :--- | :--- |
| **P0** | 用户本次提问 | `<= 600` | 原文（先脱敏） |
| **P0** | 波次核心状态与摘要 | `<= 1,000` | `agentType`、运行态/`stopAttribution`、`title`、`summary`、`decisionNote`、`userPrompt`（截断至 400） |
| **P1** | 计划清单、漏项、告警与交付回执 | `<= 1,400` | `planSteps`、`checklistAudit`（高水位未结案/被移除项）、`activeGuardrail`、`deliveryReceipt`、最近 6 条 `RuleAlert`、`historicalTrap` |
| **P1** | 触碰与检阅文件列表 | `<= 800` | `touchedFiles`、`inspectedFiles`（去重、相对路径化、最多各 20 条） |
| **P2** | 最近 N 轮对话/步骤摘要 | `<= 2,200` | 最近 3–5 个 `TurnProjection` 的简明摘要 + 最近 12 条 `microSteps` / 关键 `lastErrorMessage` / `codeChanges` 统计 |
| **P2** | 可选旁路多轮追问历史 | `<= 1,000` | 最近 3 轮 `BtwEphemeralTurn`（若选用决策 #3 方案 A） |
| **P3** | 可选只读仓库快照（默认关闭或按需） | `<= 1,000` | `BtwRepoEnricherPort` 返回的 `git diff --stat` / 极简变更片段 |
| **硬顶** | **总 `userPrompt` 上限** | **`<= 8,000`** | 含段落标题与截断标记；实际常见波次约 2,000–4,500 chars |

### 4.4 隐私脱敏、幻觉护栏与防误触限流
1. **外发前强制脱敏（复用并扩展现有规则）**：
   - 在 `buildBtwContextPack` 内对全部字段与用户提问执行纯正则脱敏：常见 API Key 前缀（`sk-`、`sk-ant-`、`ghp_`、`xoxb-`、`AKIA...`）、`Bearer <token>`、`Authorization:` / `Cookie:` 头值、`password=` / `secret=` / `token=` / `api_key=` 键值对、PEM 私钥块、URL 查询参数中的凭证，统一替换为 `[REDACTED]` 并累计 `redactedCount`；
   - 错误路径与报错文本同样复用 `scrubSecretFromText` 防止响应回显泄露 key。
2. **0 工具诚实回答系统提示词（约束不编造）**：
   - 明确声明角色：你是 Vigil 灵动岛的旁路只读助手，**没有任何工具权限**，无法读取未提供的文件内容或执行命令；
   - 严格约束：**只基于下方提供的波次实时快照回答**；若快照中不包含某项细节（例如某行具体代码实现或未记录的日志），必须直接说明“当前监控摘要中未包含该细节，无法确认”，严禁编造文件名、行号、命令结果或原因；
   - 风格要求：中文、直接给结论、控制在 3–8 行高信息密度表达，不寒暄、不重复提问。
3. **超时、取消与防误触限流**：
   - 单次请求默认超时 **`20,000ms`**（流式首包 `12,000ms`），通过 `AbortController` 挂载；用户点 `×`、按 `Esc`、关闭卡片、切换波次或发起新提问时立即 `btw_ask_cancel` 中止在途 HTTP 请求；
   - 防误触限流：同波次并发最多 **1 条**在途 `/btw`（新问自动取消旧问）；全局滑窗限流（例如每分钟 `<= 12` 次，防止脚本或连击烧额度），超限返回友好提示与重试秒数。

---

## 五、跨宿主与多态卡片交互设计（macOS 灵动岛原生体验）

### 5.1 入口布局与多态卡片策略（复用 `WaveCardView.swift:5122`）

当前 `WaveCardView.swift` 的 `dockLeadingModeSlot(systemName:isActive:)` 已明确预留了 `/btw` 原地扩展位置。交互按卡片状态分三类处理：

| 卡片状态 | 现有底栏 | `/btw` 触发方式 | 视觉与安全保护 |
| :--- | :--- | :--- | :--- |
| **运行中 / 卡住且支持纠偏**（AGY / Claude / Codex / Pi / DSH / WorkBuddy，或运行中 ExternalTask） | `liveSteeringBottomDock` | 1. 在输入框键入 `/btw `（前缀触发）自动原地切入旁路态；<br>2. 点击左端 `dockLeadingModeSlot` 在「纠偏」(`arrow.turn.down.right`) ↔「旁路问」(`sparkles` 或 `bubble.left`) 间切换 | 切换为旁路态时，图标与边框由 `PulsePalette.sky` 平滑转为 **`PulsePalette.violet`**，占位文案变为“旁路问一句（不打断任务，仅查当前摘要）…”，隐藏「暂停」与图片按钮，发送按钮文案变为 **「问一句」**，右侧或下方附微标签 **「仅旁路 · 不打断任务」** |
| **已结束外部任务卡片**（Multica / Linear） | `settledReworkBottomDock` | 同上（键入 `/btw ` 或点 `dockLeadingModeSlot`） | **关键防误操作**：切入 `/btw` 态后，**立刻隐藏**琥珀色警示“发送后将公开发表到 `<target>` 评论区并触发 AI 重跑”及图片附加按钮（同时停用 `⌘V` 粘贴图片拦截），改为 **`PulsePalette.violet`** 与微标签「仅旁路 · 不发表公开评论」，彻底杜绝误发公开评论 |
| **已结束本地卡片 / 不支持纠偏的运行中卡片**（如 Copilot） | **当前无底栏** | 详见第八章决策 #4（**推荐方案 A**：在卡片头/操作区放一个轻巧「问一句」微按钮，点击后才临时展开紧凑单行 `/btw` 输入槽，避免所有已完成卡片常驻增高） | 展开态与上述旁路态样式完全一致；清空关闭后收起回原高度，守住紧凑克制审美 |

> **输入体验细节**：
> - 当用户输入 `/btw`（带空格）时自动剥离前缀并进入旁路态；若此时按退格删除空内容且处于旁路态，可温和切回默认模式（或点左端图标切换），避免用户被“锁死”在旁路态。
> - `⌘V` 粘贴图片仅在纠偏/评论模式下生效；旁路纯文本模式下正常粘贴文本。
> - `Enter` 直接提交（`.onSubmit`），`Esc`（`.onExitCommand`）优先取消在途请求或关闭输入/浮条。

### 5.2 阅后即焚回答浮条（Anchored Ephemeral Strip）

严格适配灵动岛固定宽 `580pt`（卡片可用宽 `548pt`、内行 `528pt`）、最大高 `540pt` 的物理空间，参考现有 `DeliveryReceiptStrip` / `pendingSteeringStrip`（`WaveCardView.swift:5250–5334`）的克制语言：

1. **锚定位置**：紧贴 `pinnedBottomCommandDock` **正上方**（不盖住标题与状态灯，也不挤垮底栏；绝不使用系统 `.popover` 或 `Menu`，遵循 `WaveTopologyDrilldownView.swift:15` 规范）。
2. **有界高度与滚动**：外框圆角 `10pt`，柔雾淡紫极轻描边（`PulsePalette.violet.opacity(0.28)`），背景 `PulsePalette.silkSubFill`；回答正文置于有界 `ScrollView` 内，**`maxHeight: 160–180pt`**（当卡片接近 `540pt` 上限时自适应收紧，不撑爆抽屉）。
3. **文本渲染**：
   - 使用流式增量追加（或决策 #2 选非流式时展示简洁加载态）；
   - 支持 `.textSelection(.enabled)` 自由划选复制；
   - 仅使用 SwiftUI `AttributedString(markdown:options:)` 做轻量**内联** Markdown（加粗、行内代码、链接），不引入重型 WebView/Markdown 渲染器；代码块保持等宽字体轻底色显示。
4. **顶部元信息行（极简单行）**：左侧 `violet` 小点 + `仅旁路` + 问题微摘录（单行截断）；右侧低调展示来源角标（如 `Pi 自动发现 · deepseek-chat` 或 `已脱敏 1 处`）与 `×` 关闭按钮。
5. **底部动作条**：
   - **「复制」**：复制纯文本回答（底部 `toastLayer` 轻提示「已复制 ✓」）；
   - **「转成纠偏指令」**：仅当 `wave.supportsLiveSteering && wave.steeringCapabilities?.canSoftInject == true && (wave.isRunning || statusKind == .stalled)` 时显示。点击后将本次提问（或用户编辑稿）**预填**进 `softSteeringText` 并切回 `sky` 纠偏态，**绝不自动发送**；
   - **「继续追问」**（若选用决策 #3 方案 A）：聚焦输入框并保留最近 3 轮内存上下文，浮条显示 `1/3` 微标；
   - **「× 关闭」**：立即清除本波临时浮条、中止在途请求并释放防折叠锁。
6. **降级态（`no_credentials`）**：浮条内不显示吓人的红字错误，而是清晰说明“本机暂未检测到可用的模型凭证，已为你打包好当前波次上下文（已脱敏）”，提供两个主次分明的按钮：**「一键复制带上下文提问」** 与 **「前往模型设置 ↗」**（调用 `store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)`）。

### 5.3 焦点与防折叠联动（避免鼠标移出误收起）
- 输入框激活时：调用 `store.setInlineInputActive(id: "btw-input-\(wave.id)", active: store.isExpanded && engaged)`——同步触发 `NotchPanelController.syncKeyWindowEligibility()` 获取键盘焦点并抑制抽屉内 Tab 切换热键；
- 回答浮条打开（含请求中 / 已展示 / 降级态）时：调用 `store.setReadingOverlayActive(true, id: "btw-\(wave.id)")`（复用 `topology-` / `rollback-` 既有模式，见 `WaveCardView.swift:878–883`），保证 `shouldHoldExpanded()` 返回 `true`，用户阅读/划选/复制时鼠标移出灵动岛不会中途自动收起；
- 点 `×`、按 `Esc` 彻底关闭或 `onDisappear` 时：立刻释放两个 ID，并向 Daemon 发送 `btw_ask_cancel`（若仍在途）。

---

## 六、协议契约（IPC）与状态流转

### 6.1 新增 IPC 消息契约（`src/ports/live.ts` & `macos/Sources/.../ProtocolModels.swift`）

严格独立于 `headless_steer_enqueue` 与 `orchestrator_post_comment`，100% 向后兼容：

| 方向 | 消息类型 (`type`) | 关键字段 | 说明 |
| :--- | :--- | :--- | :--- |
| **Client → Daemon** | `btw_ask` | `requestId`、`waveId`、`sessionId`、`question`、`history?: BtwEphemeralTurn[]`、`includeRepoStat?: boolean` | 发起一次只读旁路提问；若同波已有在途请求则自动取消前序 |
| **Client → Daemon** | `btw_ask_cancel` | `requestId`、`waveId?` | 用户点 `×`、按 `Esc`、关闭浮条或换波时立即中止在途请求 |
| **Daemon → Client** | `btw_ask_chunk` | `requestId`、`waveId`、`seq`、`delta` | 流式增量文本片段（若决策 #2 选方案 A，按 `>= 30ms` 节流合并发送防 IPC 洪峰） |
| **Daemon → Client** | `btw_ask_result` | `BtwAskResult` 完整字段 | 终止帧（成功/取消/降级/失败必发恰好一次），保证前端状态机收敛无悬挂 |

### 6.2 状态流转与错误码人话映射

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> asking: 提交 btw_ask
  asking --> streaming: 收到首条 btw_ask_chunk
  asking --> fallback: no_credentials / llm_disabled_by_policy
  asking --> failed: timeout / auth_failed / quota / network_error
  asking --> cancelled: btw_ask_cancel
  streaming --> done: btw_ask_result ok=true
  streaming --> failed: 中途断流 / 超时
  streaming --> cancelled: btw_ask_cancel
  done --> asking: 继续追问 最多保留3轮
  done --> idle: 关闭 / Esc / 切换波次
  fallback --> idle: 关闭 / 复制完成
  failed --> asking: 重试
  failed --> idle: 关闭
  cancelled --> idle: 立即释放
```

| 错误码 (`errorCode`) | 灵动岛友好文案（禁止暴露原始堆栈或 Key） | 可执行动作 |
| :--- | :--- | :--- |
| `no_credentials` | 「未检测到可用模型凭证，已打包当前波次上下文」 | 一键复制提问 / 前往模型设置 ↗ |
| `llm_disabled_by_policy` | 「外部模型开关已关闭，开启后可直接旁路提问」 | 前往模型设置 ↗ / 复制上下文提问 |
| `auth_failed` | 「模型凭证鉴权失败，请检查 Key 或代理配置」 | 前往模型设置 ↗ / 复制上下文提问 |
| `quota_or_upstream` | 「模型服务暂时不可用或额度不足，请稍后重试」 | 重试 / 前往模型设置 ↗ |
| `timeout` | 「回答超时（20s），可缩短问题或重试」 | 重试 / 复制上下文提问 |
| `rate_limited` | 「提问过于频繁，请稍等几秒再试」 | 自动倒计时提示 |
| `wave_not_found` | 「当前波次上下文已归档或不存在」 | 关闭 |
| `empty_question` | 「请输入你想确认的问题」 | 聚焦输入框 |
| `cancelled` | （静默收起或保留已生成片段标注“已停止”） | — |

### 6.3 设置与用量审计落位（零顶层 Tab 膨胀）
- **模型来源配置**：完全沿用 `设置 → 工具与运行 → 模型配置`（`store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)`）；macOS 通过既有 `store.llmConfig` 即可在打开输入框前判定当前状态（有激活角色 / 有免配发现渠道 / 无凭证）。
- **费用与缓存审计**：`src/adapters/diagnoser/usage-ledger.ts` 的 `KNOWN_REASON_MAP` 新增条目：
  - `reason: 'btw_side_ask'`
  - `label: '灵动岛旁路提问'`
  - `triggerNote: '仅主动输入 /btw 或点击「问一句」时触发'`
  自动汇入既有「消耗与模型审计」面板，无需新增任何页面或表结构。

---

## 七、分期交付计划与验收/回归测试矩阵

### 7.1 分期交付计划
- **Phase 1（MVP 闭环）**：
  1. 纯领域 `src/domain/btw-context.ts`（打包、8,000 chars 分层预算裁剪、正则敏感信息脱敏、0 工具系统提示词）；
  2. `src/adapters/diagnoser/llm-http-client.ts` 新增带 `AbortSignal` 的 SSE 流式支持（若决策 #2 选方案 A；否则复用 `callLlmCompletion`）并支持 3 协议解析；
  3. `JsonlUsageLedger` 注册 `btw_side_ask`；
  4. `src/app/daemon/btw-coordinator.ts`（渠道解析、限流、取消、内存临时追问栈）+ Unix Socket IPC 接线（`btw_ask` / `btw_ask_cancel` / `btw_ask_chunk` / `btw_ask_result`）；
  5. macOS `WaveCardView` 原地扩展 `dockLeadingModeSlot` + `/btw ` 前缀识别 + 外部任务隐藏公开评论警示 + 锚定浮条 + `setInlineInputActive` / `setReadingOverlayActive` 防折叠联动 + 无凭证复制降级；
  6. （可选随 Phase 1）已结束本地卡片 / 无底栏卡片轻量「问一句」入口（按决策 #4）。
- **Phase 2（增强项 · 按实际需求推进）**：
  1. 可选 `BtwRepoEnricherPort` 只读 `git diff --stat` / 有界代码片段增强（响应“刚改了哪几行”类问题）；
  2. 可选宿主原生只读无工具 CLI 通道 B（`claude -p --tools "" --no-session-persistence` 等），仅面向纯 OAuth 登录且显式开启的用户；
  3. 可选在 `LlmConfigSnapshot` 新增独立 `btw` 角色绑定（让用户可把 `/btw` 固定绑定到最快的便宜小模型，如 `flash` / 本地模型，与 `diagnosis` 分离）。

### 7.2 验收与回归测试矩阵

| 层级 | 测试目标 | 关键断言 |
| :--- | :--- | :--- |
| **架构纯度** | `npm run check:purity` | `src/domain/btw-context.ts` 零 Node I/O、零 `ports`/`adapters`/`app` 引用 |
| **纯领域单测** | `tests/domain/btw-context.test.ts` | ① 超长输入严格 `<= 8,000 chars` 且保留 P0 问题；② 正确覆盖 `checklistAudit` 漏项/告警/`deliveryReceipt`；③ API key / Bearer / `secret=` / 私钥块 100% 替换为 `[REDACTED]` 并统计 `redactedCount`；④ 空波次字段安全降级不崩；⑤ 追问历史超过 3 轮只保留最新 3 轮 |
| **HTTP / 流式与脱敏** | `tests/adapters/llm-http-btw.test.ts` | ① 3 种协议（`openai-completions` / `openai-responses` / `anthropic-messages`）SSE 分片解析与非流式兼容；② `AbortSignal` 取消立即中断；③ 报错回显经 `scrubSecretFromText` 不含明文 key；④ `usage-ledger` 正确记录 `btw_side_ask` |
| **Daemon 与 IPC 集成** | `tests/app/btw-coordinator.test.ts` | ① 绝不写 `steering/`、不记录 `manual_interrupt`、不改 Layer 1/2；② 同波并发自动取消前序；③ 全局滑窗限流返回 `rate_limited`；④ 无凭证返回 `no_credentials` + 脱敏 `fallbackPrompt`；⑤ `btw_ask_cancel` 正确发出终结帧且释放资源；⑥ 外部开关策略严格符合决策 #5 |
| **macOS 协议与状态机** | `macos/Tests/AgentPulseProtocolTests/` | ① `btw_ask*` 双向编解码与旧 Daemon 兼容；② `/btw ` 前缀识别、剥离与模式往返切换；③ 外部任务卡片切入 `/btw` 后公开评论警示与图片按钮严格隐藏；④ 回答浮条打开期间 `shouldHoldExpanded()` 保持 `true`，`×` / `Esc` 释放且触发 cancel；⑤ 「转成纠偏指令」仅预填不自动发送 |
| **macOS 视觉与几何边界** | 离屏渲染快照校验 | 在固定 `580pt` 宽、`540pt` 最大高边界下，运行中 / 外部任务 / 已结束本地 / 无凭证降级 / 长回答滚动 5 种状态均不裁切、不溢出、无系统 `.popover` 弹出 |
| **工程门禁** | 全量验证 | `npm run check:purity`、`npm run typecheck`、`npx vitest run`、`swift test`、`mcak dev --no-restart` 全绿 |

---

## 八、待你确认的关键决策（确认后立即开干）

请确认以下 5 项产品策略（括号内为推荐默认值）：

1. **执行后端策略**：
   - **方案 A（推荐）**：v1 仅走 `LlmConfigManager` 免配直连（0 工具 HTTP，复用 Pi / Claude Settings / Codex Config / cc-switch / 环境变量 / 自定义配置）+ 无渠道时优雅降级为「一键复制带上下文提问」；
   - **方案 B**：v1 同步接入 Claude / Codex / Pi 只读无工具 CLI 子进程兜底纯 OAuth 用户（冷启动 2–5s，宿主不对称且需维护跨版本禁工具参数）。
2. **回答呈现形式（流式 vs 一次性）**：
   - **方案 A（推荐）**：v1 即支持 3 协议 SSE 逐字流式输出 + 随时 `Esc` / `×` 中止（体感快、长答案不必干等）；
   - **方案 B**：v1 先复用现有非流式 `callLlmCompletion` 跑通闭环，后续再补 SSE。
3. **对话深度（单轮即弃 vs 轻量多轮追问）**：
   - **方案 A（推荐）**：单波次内存保留最近 **3 轮**旁路追问（点 `×` 或切波即清，绝不落盘），兼顾“补问一句为什么”与阅后即焚克制感；
   - **方案 B**：严格单轮阅后即焚（新提问直接覆盖旧回答）。
4. **已结束 / 不可纠偏卡片的入口形态**：
   - **方案 A（推荐）**：运行中且已有底栏的卡片原地复用底栏；**已结束本地卡片或无底栏卡片**在卡头/操作区放一个轻巧的「问一句」微按钮，点击才展开输入框（保持已完成卡片紧凑不增高）；
   - **方案 B**：所有卡片一律常驻底栏输入框。
5. **「外部模型总开关关闭」时的免配策略**：
   - **方案 A（推荐）**：`llm.enabled` 历史上是后台自动诊断的防误花钱开关；只要用户**主动发起 `/btw`** 且本机已自动发现可用渠道（如 Pi / Claude / Codex / cc-switch），允许按需直连（并在浮条角标明示所用模型来源）；
   - **方案 B**：严格受 `llm.enabled` 总开关门控，关闭时提示先去设置页开启后才可直连。
