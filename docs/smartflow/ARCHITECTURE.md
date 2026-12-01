# SmartFlow 技术架构设计文档

> **版本**：v0.3（2026-11-24 三层生命周期归宿模型：`需求活手册 Feature Brief` × `仓库长期规范 Repo Rule` × `个人通用 Stage`）  
> **定位**：跨 Agent 的人机交互对齐与流程编译工作台（高频需求活手册 + 长期工程基线 + `pi-usage-ext` 执行归因底座）  
> **演进基座**：由 `pi-usage-ext` 六边形架构迁移并升维而来

---

## 1. 产品定位与核心原则

### 1.1 一句话定位

**SmartFlow** 是一款本地优先（Local-First）、跨 Coding Agent（Pi / Claude Code / Codex / Cursor 等）的 **工程轨迹工作台与流程编译器**：
- **高频底座（解决留存与“毕业即流失”）**：将本机所有 Agent 的会话日志结构化入库，提供毫秒级的跨 Agent 命令检索、报错回溯、会话回忆与多维消耗归因（*Agent 版 Atuin + 归因工作台*）。
- **核心价值（拉高工程基线）**：基于同一份结构化轨迹（Canonical Trace IR），用确定性算法自动发现反复踩过的坑、反复口头纠正的规矩、以及反复执行的多步命令流程，经人机 Diff 审批后，**编译为可入 Git 仓库的标准工程资产（L1 Rule / L2 Skill+脚本 / L3 Hook）**，并持续监测资产合入后的生效与违约情况。

### 1.2 与记忆插件（如 `claude-mem`）的明确边界

| 维度 | 记忆插件（`claude-mem` / `mem0`） | SmartFlow（轨迹台 + 流程编译器） |
| :--- | :--- | :--- |
| **核心隐喻** | 海马体（情景记忆，Runtime RAG） | 工程黑匣子 + 肌肉记忆编译器（Compile-time） |
| **解决的问题** | “上周三我们聊了什么？”（回忆上下文） | “之前跑通的命令在哪？” + “别再让我教第二遍，把它固化成规矩/脚本/门禁” |
| **数据收敛方向** | 越攒越多（向量库/摘要流） | 原始轨迹服务人类检索；提炼产物**越炼越少、越炼越硬** |
| **产物形态** | 黑盒本地 DB（卸掉插件即失效） | 标准工程文件（`AGENTS.md` / `SKILL.md` + `scripts/` / `hooks`），可 `git commit` 共享 |
| **关系** | **不重复造 RAG 记忆轮子**，可和平共存 | 保留强 Schema 的 Trace IR，只服务于**检索、证据溯源、确定性挖掘、效果验证** |

### 1.3 四条铁律（工程指导原则）

1. **确定性优先，LLM 受控补位**：所有计数、聚合、账单统计、三幕剧判定、多步序列挖掘均由确定性代码/SQL 完成；LLM 仅在压缩好的结构化 `EvidenceBundle` 上做封闭式分类与草案起草，严禁将 Raw Log 整包扔给大模型“算命”。
2. **冷启动即热引擎回放**：历史会话考古（冷启动）与日常增量捕获共用同一套解析与挖掘流水线，不存在两套口径。
3. **证据强绑定（Every Claim Has Evidence）**：任何一条提炼出的 Rule / Skill / Hook 草案，必须携带 `evidence_ids` 指向精确的 `turn_id` / `tool_invocation_id`，GUI 可一键下钻核验原始现场。
4. **吸取 `pi-usage-ext` 形态教训**：`pi-usage-ext` 曾验证“常驻本地 Web 页面（如 `localhost:5757`）在终端开发流中几乎不会被日常打开”。因此 SmartFlow 的高频交互定位为 **TUI/CLI + 原生轻量 macOS 桌面端（全局快捷键秒唤起，复用 `macos-app-kit` 签名更新体系）**，绝不做没人点的浏览器后台页。

---

## 2. 总体架构与目录规划

延续 `pi-usage-ext` 的 **六边形架构（Hexagonal Architecture）**，严格保持 `adapters → core` 单向依赖，在 `smartFlow/` 下采用 Monorepo 结构平滑承接迁移与二开：

```mermaid
flowchart TB
    subgraph Sources["多源 Agent 会话日志（只读输入）"]
        S1["Pi / Multica JSONL"]
        S2["Claude Code JSONL"]
        S3["Codex Rollout JSONL"]
    end

    subgraph AdaptersDriven["packages/adapters (Driven 适配器)"]
        A1["Session Adapters<br/>(pi / claude / codex)"]
        A2["SQLite Trace Store<br/>(node:sqlite + FTS5)"]
        A3["Bounded LLM Synthesizer<br/>(Structured Output)"]
        A4["Asset Exporter<br/>(AGENTS.md / Skill / Hook)"]
    end

    subgraph Core["packages/core (纯 TS，零 IO 依赖)"]
        C1["domain/usage & attribution<br/>(迁移自 pi-usage-ext)"]
        C2["domain/trace & normalizer<br/>(命令骨架 & 错误指纹)"]
        C3["domain/miner<br/>(捡坑 / 捡流程 / 捡纠偏)"]
        C4["domain/distill<br/>(L1/L2/L3 路由 & 生命周期)"]
        C5["application/usecases<br/>(Ingest / Search / Overview / Distill / Verify)"]
    end

    subgraph Driving["apps (Driving 交互面)"]
        D1["apps/cli<br/>(考古扫描 / 搜索 / 诊断)"]
        D2["apps/pi-ext<br/>(原 pi-usage-ext 薄壳 TUI)"]
        D3["apps/desktop<br/>(Phase 2: 原生 macOS 轨迹台 + Diff 审批)"]
    end

    Sources --> A1 --> C5
    C5 <--> A2
    C5 --> C1 & C2 & C3 & C4
    C5 --> A3
    C5 --> A4
    D1 & D2 & D3 --> C5
```

### 仓库目录布局

```text
smartFlow/
├── docs/
│   └── ARCHITECTURE.md              # 本文档
├── packages/
│   ├── core/                        # 纯 TypeScript 领域与用例层（禁止 import node:fs / sqlite / pi API）
│   │   ├── domain/
│   │   │   ├── usage.ts             # [迁移] 双口径 TokenAmount / Cost
│   │   │   ├── session.ts           # [迁移+扩展] 跨 Agent 会话模型
│   │   │   ├── attribution.ts       # [迁移] 工具/思考/最贵轮次归因
│   │   │   ├── dimensions.ts        # [迁移] 文件类型/MCP/Skill 维度聚合
│   │   │   ├── subagent.ts          # [迁移] 子代理运行归因
│   │   │   ├── trace.ts             # [新增] Canonical TraceEvent / ToolInvocation
│   │   │   ├── normalizer.ts        # [新增] cmd_skeleton & error_fingerprint 纯函数
│   │   │   ├── miner.ts             # [新增] Trap / Workflow / Correction 确定性挖掘器
│   │   │   └── distill.ts           # [新增] L1/L2/L3 路由决策树 & 资产状态机
│   │   └── application/
│   │       ├── port/driven/         # TraceSource / TraceStore / LlmSynthesizer / AssetWriter
│   │       ├── port/driving/        # WorkbenchQueries / DistillCommands
│   │       └── usecase/             # SyncTraces / SearchTraces / GetOverview / MineSignals / DistillAsset / CheckViolations
│   └── adapters/                    # 所有 IO、数据库、模型调用、文件系统适配
│       ├── sources/
│       │   ├── pi-source.ts         # [由 pi-session-source.ts 升级] 补全 user + toolResult + 完整命令
│       │   ├── claude-source.ts     # [新增] ~/.claude/projects/**/*.jsonl
│       │   └── codex-source.ts      # [新增] ~/.codex/sessions/**/*.jsonl
│       ├── storage/
│       │   └── sqlite-store.ts      # [新增] 基于 Node 22 原生 node:sqlite + FTS5
│       ├── llm/
│       │   └── bounded-synthesizer.ts # [新增] 便宜快模型 Structured Output 封装
│       └── writers/
│           └── asset-exporter.ts    # [新增] 生成 AGENTS.md / CLAUDE.md / SKILL.md + scripts / Hooks
├── apps/
│   ├── cli/                         # Phase 1 首交付：sync / search / stats / mine / inspect
│   ├── pi-ext/                      # 原 pi-usage-ext 迁移为薄壳，复用 core + sqlite 索引
│   └── desktop/                     # Phase 2：轻量原生 macOS 轨迹台（配合 macos-app-kit）
├── package.json                     # npm workspaces
└── tsconfig.base.json
```

---

## 3. 核心底座：Canonical Trace IR（SQLite + FTS5 Schema）

运行环境为 Node v22+，直接使用内置 `node:sqlite`（`DatabaseSync`，WAL 模式，零原生 C++ 编译依赖），数据库落盘于 `~/.smartflow/trace.db`。

### 3.1 完整 DDL 设计

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- 1. 增量同步游标表（冷启动全量回放 + 日常秒级追尾共用）
CREATE TABLE IF NOT EXISTS ingest_cursors (
  file_path        TEXT PRIMARY KEY,
  agent            TEXT NOT NULL,          -- 'pi' | 'multica' | 'claude' | 'codex'
  file_size        INTEGER NOT NULL DEFAULT 0,
  mtime_ms         INTEGER NOT NULL DEFAULT 0,
  byte_offset      INTEGER NOT NULL DEFAULT 0,
  last_synced_at   INTEGER NOT NULL
);

-- 2. 跨 Agent 统一会话表
CREATE TABLE IF NOT EXISTS sessions (
  session_id       TEXT PRIMARY KEY,       -- '<agent>:<raw_session_id>' 防跨工具冲突
  agent            TEXT NOT NULL,          -- 'pi' | 'multica' | 'claude' | 'codex'
  file_path        TEXT NOT NULL,
  cwd              TEXT,
  project_key      TEXT,                   -- 归一化项目名（如 git root basename）
  git_branch       TEXT,
  title            TEXT,                   -- /name 或首条清洗后的 user 消息
  started_at       INTEGER NOT NULL,
  last_active_at   INTEGER NOT NULL,
  turn_count       INTEGER NOT NULL DEFAULT 0,
  burn_input       INTEGER NOT NULL DEFAULT 0,
  burn_output      INTEGER NOT NULL DEFAULT 0,
  burn_reasoning   INTEGER NOT NULL DEFAULT 0,
  cache_read       INTEGER NOT NULL DEFAULT 0,
  cache_write      INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL
);
CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_key, last_active_at DESC);

-- 3. 轮次表（保留 User 原话 + Assistant 摘要 + 用量双口径）
CREATE TABLE IF NOT EXISTS turns (
  turn_id          TEXT PRIMARY KEY,       -- '<session_id>:<entry_id_or_seq>'
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  seq              INTEGER NOT NULL,       -- 会话内严格递增序号
  role             TEXT NOT NULL,          -- 'user' | 'assistant' | 'compaction' | 'usage'
  timestamp        INTEGER NOT NULL,
  model            TEXT,
  provider         TEXT,
  text_content     TEXT,                   -- 清洗后的用户/助手文本（用于检索与纠偏粗筛）
  stop_reason      TEXT,
  burn_input       INTEGER NOT NULL DEFAULT 0,
  burn_output      INTEGER NOT NULL DEFAULT 0,
  burn_reasoning   INTEGER NOT NULL DEFAULT 0,
  cache_read       INTEGER NOT NULL DEFAULT 0,
  cache_write      INTEGER NOT NULL DEFAULT 0,
  raw_byte_offset  INTEGER                 -- 指向原始 JSONL 字节偏移，支持精准回溯原文
);
CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_turns_role_ts ON turns(role, timestamp DESC);

-- 4. 工具调用与执行结果配对表（整个轨迹台与挖掘引擎的心脏）
CREATE TABLE IF NOT EXISTS tool_invocations (
  invocation_id     TEXT PRIMARY KEY,      -- '<session_id>:<tool_call_id>'
  session_id        TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  turn_id           TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
  seq               INTEGER NOT NULL,      -- 会话内工具调用序号
  timestamp         INTEGER NOT NULL,
  tool_name         TEXT NOT NULL,         -- 归一化工具名：'bash' | 'read' | 'edit' | 'write' | 'mcp' | 'skill' | 'subagent' | ...
  raw_tool_name     TEXT NOT NULL,         -- 原生工具名（如 Bash / exec_command / Edit）
  action_kind       TEXT NOT NULL,         -- 'exec' | 'file_read' | 'file_mutate' | 'search' | 'mcp' | 'skill' | 'other'
  raw_command       TEXT,                  -- 完整未截断命令（仅 exec 类）
  cmd_skeleton      TEXT,                  -- 归一化命令骨架（如 'mvn compile -DdotGitDirectory=<PATH>'）
  primary_target    TEXT,                  -- 文件路径 / MCP server / Skill 名
  args_json         TEXT,                  -- 结构化参数摘要（≤ 4KB）
  is_error          INTEGER NOT NULL DEFAULT 0, -- 0=成功 / 1=失败 / -1=未配对(中断)
  exit_code         INTEGER,               -- 从输出或元数据提取（如有）
  error_fingerprint TEXT,                  -- 剥离路径/行号/时间后的稳定报错指纹
  error_snippet     TEXT,                  -- 报错核心片段（≤ 1KB，作审批证据）
  duration_ms       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inv_session_seq ON tool_invocations(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_inv_skeleton ON tool_invocations(cmd_skeleton, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_inv_err_fp ON tool_invocations(error_fingerprint, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_inv_target ON tool_invocations(primary_target);

-- 5. FTS5 全文检索引擎（支撑出路 2 的高频秒搜）
CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  turn_id UNINDEXED,
  session_id UNINDEXED,
  text_content,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS invocations_fts USING fts5(
  invocation_id UNINDEXED,
  session_id UNINDEXED,
  raw_command,
  primary_target,
  error_snippet,
  tokenize = 'unicode61'
);

-- 6. 挖掘信号池（宽进严出：确定性算法写入，不直接打扰用户）
CREATE TABLE IF NOT EXISTS signals (
  signal_id         TEXT PRIMARY KEY,
  signal_type       TEXT NOT NULL,         -- 'trap' | 'workflow' | 'correction'
  project_key       TEXT,                  -- NULL 表示全局候选
  fingerprint       TEXT NOT NULL,         -- 聚合同类事件的唯一键（trap_fp / workflow_hash / norm_key）
  session_id        TEXT NOT NULL,
  detected_at       INTEGER NOT NULL,
  confidence        REAL NOT NULL DEFAULT 1.0,
  evidence_ids_json TEXT NOT NULL,         -- JSON 数组：关联的 turn_id / invocation_id
  payload_json      TEXT NOT NULL,         -- 结构化特征快照（如三幕剧的 3 个节点、命令序列、用户原话）
  llm_verdict_json  TEXT,                  -- 仅 correction 类或精判后回填
  status            TEXT NOT NULL DEFAULT 'raw' -- 'raw' | 'promoted' | 'dismissed' | 'expired'
);
CREATE INDEX IF NOT EXISTS idx_signals_fp ON signals(signal_type, fingerprint, detected_at DESC);

-- 7. 资产台账与生效监控（L1 Rule / L2 Skill / L3 Hook 的生老病死）
CREATE TABLE IF NOT EXISTS assets (
  asset_id               TEXT PRIMARY KEY,
  level                  TEXT NOT NULL,    -- 'L1_RULE' | 'L2_SKILL' | 'L3_HOOK'
  scope                  TEXT NOT NULL,    -- 'global' | 'project'
  project_key            TEXT,
  title                  TEXT NOT NULL,
  fingerprint            TEXT NOT NULL,    -- 绑定的信号指纹（用于合入后追踪是否复发）
  target_paths_json      TEXT NOT NULL,    -- 写入的文件路径列表（如 AGENTS.md / skills/xxx/SKILL.md）
  content_hash           TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'active' | 'violated' | 'upgraded' | 'archived'
  evidence_signal_ids    TEXT NOT NULL,    -- JSON 数组：产生该资产的 signal_id 列表
  violation_count        INTEGER NOT NULL DEFAULT 0,    -- 合入后同指纹复发次数
  last_hit_at            INTEGER,
  created_at             INTEGER NOT NULL,
  adopted_at             INTEGER
);
CREATE INDEX IF NOT EXISTS idx_assets_fp ON assets(fingerprint, status);
```

---

## 4. Multi-Agent Adapter 归一化契约

基于对本机三类真实会话文件的抽样验证，统一适配为 `CanonicalTraceEvent` 流。

### 4.1 三源映射表

| 目标概念 | Pi / Multica (`~/.pi/agent/sessions`, `~/.multica/pi-sessions`) | Claude Code (`~/.claude/projects`) | Codex (`~/.codex/sessions`) |
| :--- | :--- | :--- | :--- |
| **会话头** | `type === "session"` (`id`, `cwd`, `timestamp`) | 首条含 `sessionId`, `cwd`, `gitBranch` 的记录 | `type === "session_meta"` (`payload.id`, `payload.cwd`) |
| **噪音过滤** | 跳过 `<` 开头系统注入、坏 JSON 行 | **必须跳过** `*-claude-mem-observer-sessions` 目录、`isSidechain === true`、`api-request-blob`、`queue-operation`、`atis-latch` | 跳过 `base_instructions` 等系统元块 |
| **用户轮次** | `type === "message" && message.role === "user"` | `type === "user"` 且 `content` 含非 `tool_result` 的 `text` 块 | `type === "event_msg" && payload.type === "user_message"` |
| **助手与用量** | `type === "message" && message.role === "assistant"`（`usage` 含 `input/output/cacheRead/cacheWrite/reasoning`） | `type === "assistant"`（`message.usage` + `content` 含 `tool_use`） | `response_item` + `event_msg` (`agent_message` / `token_count`) |
| **工具调用** | `assistant.content[]` 中 `type === "toolCall"` (`id`, `name`, `arguments`) | `assistant.content[]` 中 `type === "tool_use"` (`id`, `name`, `input`) | `response_item` 中 `function_call` / `custom_tool_call` (`call_id`, `name`, `arguments`) |
| **工具结果配对** | `type === "message" && message.role === "toolResult"`，按 `toolCallId` 配对，直接取 `isError` | `type === "user"` 的 `content[]` 中 `type === "tool_result"`，按 `tool_use_id` 配对，取 `is_error` | `response_item` 中 `function_call_output` / `custom_tool_call_output`，按 `call_id` 配对 |

### 4.2 工具名与行为分类归一化（`action_kind`）

为了跨 Agent 挖掘不割裂，Adapter 必须将不同工具名映射为统一语义：
- `exec`：`bash` / `Bash` / `shell` / `exec_command` / `run_command`
- `file_mutate`：`edit` / `write` / `Edit` / `Write` / `MultiEdit` / `apply_patch`
- `file_read`：`read` / `Read` / `view_file`
- `search`：`grep` / `glob` / `Grep` / `Glob` / `find`
- `mcp`：`mcp` / `mcp__*`
- `skill`：`skill` / `skill:*` / `Skill`

### 4.3 对原 `pi-session-source.ts` 的 3 处定点改造

迁移 [pi-session-source.ts](file:///Users/dev/.pi/agent/extensions/pi-usage-ext/adapters/driven/pi-session-source.ts) 到 `packages/adapters/sources/pi-source.ts` 时：
1. **去掉 `if (usage == null) continue` 对轨迹流的拦截**：`readTurns` 可保留向后兼容，新增 `readTraceIncremental(filePath, fromOffset)`，完整读取 `user`、`assistant`、`toolResult`。
2. **内存暂存未闭合的 `toolCallId -> PendingInvocation`**：在同一文件流式扫描中遇到 `toolResult` 时立即闭合写入 `is_error`、`error_snippet`、`duration_ms`。
3. **取消 `bash` 命令 80 字符截断**：`raw_command` 完整保留（封顶 8KB 防异常日志），供 `normalizer.ts` 计算精确的 `cmd_skeleton`。

---

## 5. 确定性挖掘层（Deterministic Mining Layer）

所有挖掘器位于 `packages/core/domain/`，**100% 纯函数、零网络调用、可做单元测试回归**。

### 5.1 归一化引擎（`normalizer.ts`）

#### A. 命令骨架归一化（`toCommandSkeleton(rawCmd)`）
将具体命令剥离易变参数，保留稳定意图骨架：
1. 按管道/串联符（`&&`, `;`, `|`）拆分或规范化空格；剥离前缀环境变量赋值（保留键名如 `FOO=<VAL>`）。
2. 正则替换易变字面量：
   - 绝对路径 `/Users/.../foo/bar.app` → `<PATH:.app>`（保留扩展名，区分 `.app` / `.dmg` / `.plist`！）
   - UUID / 40位 Git SHA / 8+位纯十六进制串 → `<HASH>`
   - SemVer 版本号 `v1.2.3-beta.1` → `<VER>`
   - 日期时间戳 `2026-11-23` / `1795423781` → `<TS>`
   - 引号内长字符串（`>24` 字符，如 commit message / 签名身份）→ `<STR>`
3. 示例：
   - 原命令：`codesign --force --deep --sign "Developer ID Application: Example Dev" /Users/dev/dist/SmartFlow.app`
   - 骨架：`codesign --force --deep --sign <STR> <PATH:.app>`

#### B. 错误指纹归一化（`toErrorFingerprint(toolName, cmdSkeleton, errorText)`）
1. 从 `errorText` 提取最具辨识度的错误特征行（优先匹配 `ERROR` / `Exception` / `FATAL` / `ERR!` / `exit code` / `cannot ` / `failed` / `denied` / `not found`，取前 2 行有效特征）。
2. 剥离行号（`:123:45`）、内存地址（`0x7fff...`）、时间戳、绝对路径前缀、纯数字。
3. 计算 `sha1(toolName + "|" + cmdPrefix + "|" + normalizedErrorLines).slice(0, 12)` 作为稳定 `error_fingerprint`。

---

### 5.2 三大确定性挖掘器（`miner.ts`）

#### 挖掘器 1：捡坑机（Trap State Machine —— 三幕剧）
在单个会话的 `tool_invocations` 序列上跑确定性状态机：
- **Act 1（失败触发）**：`inv.action_kind === 'exec'` 且 `inv.is_error === 1` 且 `error_fingerprint` 非空 → 进入 `PendingTrap(cmd_skeleton, error_fingerprint, seq_1, ts_1)`。
- **Act 2（实质干预）**：在时间窗 `Δt ≤ 15 min` 且步数窗 `Δseq ≤ 12` 内，出现至少 1 次 `action_kind === 'file_mutate'`，**或** 后续重试的 `raw_command` 相比 Act 1 改变了命令参数（如显式追加了 `-DdotGitDirectory=...`）。
  - *关键过滤*：如果 Act 1 和 Act 3 之间**既没改文件，也没改命令参数**，说明是网络抖动/偶发超时，直接丢弃。
- **Act 3（验证通过）**：随后出现 `inv.is_error === 0`，且其 `cmd_skeleton` 与 Act 1 相同（或共享相同的工具前缀 + 子命令，如同为 `mvn compile`）→ 闭合产出 `TrapSignal`，`fingerprint = error_fingerprint`。

#### 挖掘器 2：捡流程机（Workflow Sequence Miner —— 专为 Skill/工具包设计）
专门解决截图里 **“macOS 签名 → 打包 → 重启 → 自动更新”** 这类正向多步流程的捕获：
1. **序列清洗（去噪）**：从每个会话提取 `action_kind === 'exec'` 且 `is_error === 0` 的成功命令流，**剔除纯探查/无副作用命令**（黑名单：`ls`, `pwd`, `cat`, `head`, `tail`, `grep`, `rg`, `find`, `git status`, `git diff`, `git log`, `echo`, `which`），并将相邻完全相同的骨架去重压缩。
2. **任务窗切分**：相邻两条有效命令间隔 `> 10 min` 则切分为不同任务片段（Episode）。
3. **跨会话频繁子序列挖掘**：
   - 在同一 `project_key`（或全局）的所有 Episode 上，提取长度为 `3 ~ 8` 的连续/容忍 1 步插队的命令骨架子序列（N-gram / 简版 PrefixSpan）。
   - 计算每个子序列的 `workflow_hash = sha1(skeletons.join(" -> "))`。
   - **触发门槛**：有效步数 `≥ 3` **且** 在不同会话（`distinct session_id`）中出现 `≥ 2` 次 → 产出 `WorkflowSignal`。
   - *同时记录每个步骤在多次执行中的 `raw_command` 样本*：对比不同次执行的差异位置，直接就能精准标出脚本的入参变量（例如版本号、目标路径）！

#### 挖掘器 3：捡纠偏机（Correction Two-Stage Funnel）
1. **Stage 1（确定性粗筛，零成本）**：
   - 满足上下文结构：紧跟在 `assistant`（尤其是刚执行过工具调用的 turn）之后的 `user` 消息；
   - 长度阈值：`4 ≤ length ≤ 220` 字符（长篇大论通常是派新需求，短句更像反馈纠偏）；
   - 触发特征（满足其一）：包含中文/英文纠偏/约束信号词（`不对`/`不要`/`别用`/`改成`/`一律`/`必须`/`说过`/`还是`/`又`/`instead`/`don't`/`always`/`never`）**或** 紧随其后的 assistant turn 立刻对刚编辑过的同一文件做了再次修改（**“用户说完 → 马上返工同一文件”是最强的非词表纠偏结构信号！**）。
2. **Stage 2（受约束精判，便宜快模型）**：
   - 仅对通过 Stage 1 的候选（通常 `<10%`）打包最小 `EvidenceBundle`（上一轮工具摘要 + 用户原话 + 已有 `norm_key` 活跃词表，控制单次输入 `<1500 tokens`）。
   - **防 `norm_key` 发散机制**：将该项目已有的活跃 `norm_key` 列表（通常几十条）随 Prompt 传入，强制模型**优先复用已有 key**，仅在全新语义时按 `<domain>-<topic>-<constraint>` 格式新建。
   - 强制 JSON Output：
     ```ts
     interface CorrectionVerdict {
       is_correction: boolean;
       kind: "rule" | "one_off";      // 永久规矩 vs 单次修改
       scope: "project" | "global";
       norm_key: string;              // 跨会话认亲键
       rule_summary: string;          // 一句话约束
       verifiable_by_hook: boolean;   // 是否具备机械校验可能
       confidence: number;            // 0~1
     }
     ```
   - 仅当 `is_correction === true && kind === "rule" && confidence >= 0.75` 时写入 `signals` 表。

---

## 6. L1 / L2 / L3 分层路由决策树与生命周期闭环

**核心原则**：分层不由 LLM 自由决定，由确定性路由规则决定；默认“从轻落盘（Rule），按证据升级（Skill / Hook）”。

```mermaid
flowchart TD
    S["新信号进入 signals 表"] --> Gate{"升级闸门检查<br/>(同一指纹跨会话 ≥2 次<br/>或单会话复发 ≥2 次)"}
    Gate -- "否 (仅出现1次)" --> Pool["静默留在信号池<br/>不打扰用户"]
    Gate -- "是" --> CheckAsset{"是否已绑定<br/>Active L1 Rule?"}

    CheckAsset -- "是 (说明写进规矩后<br/>Agent 依然复发!)" --> Viol["资产标记 VIOLATED<br/>violation_count + 1"]
    Viol --> HookCheck{"可机械校验?<br/>(能映射到 PreToolUse /<br/>PostToolUse / Git Hook)"}
    HookCheck -- "是" --> L3["路由至 L3: Hook 草案<br/>(强制拦截或自动修正脚本)"]
    HookCheck -- "否" --> Rewrite["建议重写 L1 Rule<br/>(强化措辞或缩小作用域)"]

    CheckAsset -- "否 (新晋升候选)" --> TypeCheck{"信号类型判断"}
    TypeCheck -- "WorkflowSignal<br/>(有效步数 ≥ 3)" --> L2["路由至 L2: Skill + 脚本草案<br/>(SKILL.md + scripts/*.sh)"]
    TypeCheck -- "TrapSignal / CorrectionSignal" --> Danger{"是否命中高危硬红线?<br/>(如 force push / rm -rf /<br/>生产配置误改)"}
    Danger -- "是" --> L3
    Danger -- "否" --> L1["默认路由至 L1: Rule 草案<br/>(AGENTS.md / .cursor/rules)"]
```

### 三级资产产出标准与分发目标

| 层级 | 审批时展示的证据与 Diff | 落盘产物（可进 Git 仓库） | 生效与后续追踪 |
| :--- | :--- | :--- | :--- |
| **L1: Rule** | 触发的 2+ 次原始报错/纠正切片 + 关联浪费的 Token/重试次数 | 追加至项目 `AGENTS.md`（并可选同步到 `CLAUDE.md` / `.cursor/rules/*.mdc`），附带注释标记 `<!-- sf:asset_id -->` | 立即生效；后台持续监听相同 `fingerprint`，若复发自动触发违约告警 |
| **L2: Skill** | 多次执行的命令对比表（自动高亮变化的参数位）+ 完整脚本预览 | 生成 `.agents/skills/<name>/SKILL.md` + `scripts/<name>.sh`（自动 `chmod +x`，带参数检查和 `--dry-run`） | 同步软链/复制到 `~/.pi/agent/skills`、`~/.claude/skills`；统计后续 Skill 调用命中次数 |
| **L3: Hook** | 历史违约记录 + Hook 拦截条件 + 测试用例（给一条应拦截、一条应放行的命令） | 生成可执行检查脚本 + 写入对应 Agent Hook 配置（如 Claude `settings.json` hooks / Pi extension hook / `.git/hooks/pre-commit`） | 代码级 100% 确定性拦截，不再依赖 LLM 注意力 |

---

## 7. 产品交互形态：高频轨迹台 + 低频提炼工坊（出路 2）

坚决避免把“待审批收件箱”做成第一屏，信息架构按使用频率分为 **3 个核心视图**：

1. **Tab 1 · 秒搜轨迹台（高频 · 每天打开 N 次）**
   - 顶部全局搜索框（FTS5 毫秒级检索）：支持按关键词、命令（`codesign`）、报错（`dotGitDirectory`）、项目、Agent（`pi`/`claude`/`codex`）、状态（仅成功 / 仅报错）过滤。
   - **一键动作**：复制当时跑通的完整命令、跳转到所属完整会话上下文、或者直接框选几条连续命令点击 **「立即提炼为 Skill」**（主动触发，不等系统自动攒次数）。
2. **Tab 2 · 消耗与归因总览（中频 · 继承 `pi-usage-ext`）**
   - 直接复用 `core/domain/usage.ts`、`attribution.ts`、`dimensions.ts`：今日/本周 Burn vs Cache 趋势、跨 Agent 对比、Top 烧钱会话、Top 编辑文件、MCP & Skill 使用分布、Subagent 派发开销。
3. **Tab 3 · 流程雷达与资产工坊（低频高价值 · 有货才亮标）**
   - **待提炼候选**：每次最多只展示高置信度 Top 5（避免收件箱积压焦虑），每张卡片给出确定性账单（例如：“过去 14 天跨 3 个会话出现 4 次，累计引发 7 轮重试 / 消耗 42k burn tokens”）。
   - **左右分栏 Diff 审批**：左侧为只读原始会话证据切片，右侧为可编辑的 Rule / Skill 脚本 / Hook 草案，点击「合入」自动写入目标文件并登记入 `assets` 台账。
   - **资产健康度面板**：展示已合入资产列表，标红提醒“合入后仍复发（建议升 L3 Hook）”和“超过 60 天未命中/对应路径已删除（建议归档）”的规矩。

---

## 8. 迁移与分阶段实施路线图

### Phase 0：仓库初始化与 `pi-usage-ext` 迁移（1~2 天）
- [ ] 在 `/Users/dev/work/smartFlow` 初始化 npm workspaces + TypeScript 配置（Node 22, ESM）。
- [ ] 将 `~/.pi/agent/extensions/pi-usage-ext/core/domain/` 下的 `usage.ts`、`session.ts`、`attribution.ts`、`dimensions.ts`、`subagent.ts`、`aggregate.ts`、`today.ts` 及对应单元测试完整迁移至 `packages/core/domain/`，确保所有历史单测 100% 通过。
- [ ] 保持原 `~/.pi/agent/extensions/pi-usage-ext` 正常运行不中断，待 Phase 1 稳定后再切换为薄壳。

### Phase 1：Trace IR + 多源适配器 + 确定性挖掘 CLI（核心验证期 · 4~5 天）
- [ ] 实现 `packages/adapters/storage/sqlite-store.ts`（上述 7 张表 + FTS5 + 增量游标）。
- [ ] 实现 `pi-source.ts`（含 `user` + `toolResult` 配对 + 完整命令）、`claude-source.ts`（过滤 `claude-mem` 噪音）、`codex-source.ts`。
- [ ] 实现 `normalizer.ts` 与 `miner.ts`（Trap / Workflow / Correction 粗筛）。
- [ ] 实现 `apps/cli`：
  - `sf sync`：首次扫全量历史日志（冷启动），后续毫秒级增量追尾；
  - `sf search "<query>" [--ok] [--err] [--agent pi]`：体验跨 Agent 命令/报错秒搜；
  - `sf mine [--project <name>]`：输出本机真实历史日志挖出的 Trap / Workflow / Correction 候选清单。
- **Phase 1 验收门禁（Go / No-Go）**：用你本机真实的 Pi + Claude + Codex 历史日志实测，验证：
  1. 跨 Agent 搜索是否真的比翻终端/翻历史顺手；
  2. 确定性挖掘出来的 Top 10 候选中，**人工判定“确实值得沉淀”的精准率 ≥ 70%**（不达标先调优归一化与去噪规则，绝不盲目堆 UI）。

### Phase 2：受控提炼 + 原生轻量桌面轨迹台（1~2 周）
- [ ] 接入 `bounded-synthesizer.ts`（纠偏 Stage 2 精判 + Rule/Skill/Hook 草案生成，严格 JSON Schema + `norm_key` 词表复用）。
- [ ] 实现 `asset-exporter.ts`（多 Agent 规范文件写入、Skill+脚本脚手架生成、Hook 写入）。
- [ ] 搭建 `apps/desktop`（原生轻量 macOS 窗口，全局快捷键唤起，集成 `macos-app-kit` 完成本地签名、打包与自动更新），完整上线 3 个 Tab 视图。
- [ ] 将 `apps/pi-ext` 切换为直接读取 `~/.smartflow/trace.db` 的轻量 TUI，实现零重复扫盘。

### Phase 3：闭环治理与团队共享（按需演进）
- [ ] 上线 `CheckViolations` 后台检测：自动识别“合入 Rule 后同指纹复发”并推送升级 L3 Hook 建议。
- [ ] 支持将资产变更打包为标准 Git Commit / PR，沉淀团队级 Agent 工程基线。

---

## 9. 架构拍板记录（ADR · 2026-11-23）

1. **桌面端跨平台策略（架构解耦，延迟绑定壳技术）**：
   - `packages/core` 与 `packages/adapters` 通过极薄的 **Local IPC / HTTP-JSON 协议** 对外提供能力，与 UI 壳彻底解耦。
   - **选型建议**：若确定面向 macOS / Windows / Linux 跨平台发布，**Electron**（主进程直接运行 Node 22 core，零 Sidecar 胶水、开发最快）或 **Tauri v2**（前端 UI 100% 跨平台、包体 ~15MB 极轻）明显优于纯 SwiftUI（纯 SwiftUI 扩跨平台需重写 UI 层）。
   - Phase 0 / Phase 1 聚焦核心引擎与 CLI 验证，不受桌面壳选型阻塞；Phase 2 再根据当时“先做 Mac 极客自用版 vs 直接跨平台公开发布”拍板选 Electron / Tauri / SwiftUI。
2. **冷启动同步窗口（可配置化）**：
   - CLI / 引擎层通过 `~/.smartflow/config.json` 配置 `sync.lookbackDays`，**默认 30 天**，支持命令行 `--days <N>` / `--all` 覆盖。
   - Phase 2 GUI 首次启动时提供类似“开机激活向导”的引导页（选择数据源 Agent、扫描天数范围、工作区目录），首次扫描即给出结构化体检结果。
3. **`pi-usage-ext` 统一收编到 `smartFlow/`**：
   - 所有二开代码与构建产物统一落在 `/Users/dev/work/smartFlow/` 下（`packages/core` + `apps/pi-ext`）。
   - 迁移策略：先完整拷入并跑通全量测试，验证无误后将 `~/.pi/agent/extensions/pi-usage-ext` 改为指向 `smartFlow/apps/pi-ext` 的软链（保留原目录备份直至确认 `/reload` 正常）。

---

## 10. v0.2 范式升级：以「人机交互回合」为核心的受控 Stage 提炼

> **校准背景（2026-11-24 实测复盘）**：Phase 1 的 SQLite Trace IR 已成功沉淀本机 30 天 346 会话 / 73,417 轮次，但实测暴露出核心定位偏差——**93% 轮次是 Agent 机器流水账，真正承载「反复澄清、越界红线、隐性项目上下文、个人 SOP」的载体是那 ~4,500 条「人机交互回合」**。单纯分析 `bash` 报错和 `cp` 路径错误对人类阅读价值极低，必须将产品视角从“Agent 干了什么”切换为 **“人和 Agent 之间发生了什么”**。

### 10.1 核心领域模型：`InteractionEpisode`（人机交互回合）

不再以单条 `tool_invocation` 为分析主角，而是将每个交互会话切分为结构化的 **`InteractionEpisode`**（纯 TS 定义于 `packages/core/domain/interaction.ts`）：

```ts
export type InteractionCategory =
  | "boundary"        // 1. 协作红线与越界边界（如：别改 Thrift 生成产物 / 先本地预览再动脚本 / 别擅自 push）
  | "domain_context"  // 2. 隐性项目地图与避坑上下文（如：用新配置 security and refund / 本地 mock mrn_bundle_version）
  | "human_sop"       // 3. 人的标准化作业流程与交付模板（如：上线 SOP 四要素 / git worktree / glm review / macOS 签名更新流）
  | "tool_routing"    // 4. 工具与 Skill 路由偏好（如：写文档装 rkm / 读 PR 用 dev skill）
  | "one_off"         // 一次性需求或进度口水话（丢弃，不进入受控导出）
  | "chatter";

export interface InteractionEpisode {
  episodeId: string;           // `ep:${sha1(sessionId|userTurnId).slice(0,12)}`
  sessionId: string;
  agent: AgentKind;
  projectKey: string | null;
  timestamp: number;
  userTurnId: string;
  userText: string;            // 人类原话（清洗系统注入后）
  /** 上一轮 Agent 刚做了什么的极简结构化摘要（≤ 300 chars） */
  prevContext: {
    assistantTurnId?: string;
    assistantSummary?: string;
    touchedFiles: string[];
    execCommands: string[];    // 仅保留非探查命令摘要，最多 3 条
  };
  /** 人类发言后，Agent 如何落实/返工的极简摘要 */
  nextResponse: {
    assistantTurnIds: string[];
    reworkedFiles: string[];   // 与 prevContext.touchedFiles 重叠的文件（强返工信号）
    followupTurnCount: number; // 本次澄清后 Agent 又折腾了几轮
    followupBurnTokens: number;// 本次澄清额外消耗的 burn tokens（由原 usage 层量化）
  };
  /** Stage 0 确定性初筛标签（0 LLM 成本） */
  heuristicTags: Array<
    | "friction"        // 情绪摩擦/打断/反问（我都服了/怎么直接/你还是没懂/不对/别推/吓人）
    | "rework"          // 紧随其后立刻返工同一文件
    | "boundary_cue"    // 明确禁止/约束词（别/不要/禁止/不应该/必须/一律）
    | "sop_cue"         // 流程/模板/步骤/规范词（sop/流程/模板/每次/以后/worktree/review/脚本/打包）
    | "tool_cue"        // 明确指定 skill/工具（skill/mtskills/mcp/装到全局/用这个）
    | "domain_cue"      // 项目架构/配置归属纠偏（不是...是.../老配置/新配置/mock/版控/thrift）
  >;
  priorityScore: number;       // 0~100，用于排序与控制 Stage 1 预算
}
```

### 10.2 三段式受控管道（零漂移 + 证据强绑定）

```text
[Stage 0: Deterministic Episode Builder]  (纯代码，0 LLM 成本，SQLite 直读)
  输入：sessions + turns + tool_invocations（排除 multica 托管 bot、系统注入、纯进度口水话如"继续"/"提交一下"）
  动作：组装 prevContext → userText → nextResponse + 计算 heuristicTags、priorityScore、followupBurnTokens
  输出：结构化 InteractionEpisode[]（CLI `sf interactions` 立刻人类可读输出！）
            │
            ▼  仅取高价值候选（heuristicTags 非空且非纯口水话，约占全部人类发言 15%~25%）
[Stage 1: Controlled Semantic Annotator]  (受控快模型，Structured JSON + 缓存落库)
  输入：批量结构化 Episode（每次 10~15 条，附当前项目已有 canonical_topic 词表防发散）
  模型：优先读 ~/.smartflow/config.json `llm` / 环境变量 `SMARTFLOW_LLM_*`，
        未显式配置时可自动读取本机 ~/.pi/agent/models.json 的 openai-completions flash 模型（不落盘/不打印密钥）
  输出：严格 JSON Schema（落盘 `interaction_verdicts` 表，按 `episode_id + prompt_version` 缓存，永不重复花钱）：
    {
      episode_id: string,
      category: "boundary" | "domain_context" | "human_sop" | "tool_routing" | "one_off" | "chatter",
      scope: "project" | "global",
      canonical_topic: string,       // 如 "thrift-no-edit-generated" / "online-sop-template" / "use-rkm-for-docs"
      human_summary: string,         // 人类一眼秒懂的一句话（描述“你澄清了什么/立了什么规矩”）
      export_target: "L1_RULE" | "L2_SKILL" | "L3_HOOK" | "NONE",
      draft_rule_or_spec: string,    // 可直接用于导出的受控规范/SOP 草案
      confidence: number             // 0~1
    }
            │
            ▼
[Stage 2: Cross-Session Clustering & Human-Readable Report]  (纯确定性聚合)
  动作：剔除 one_off/chatter 与 confidence < 0.72；按 (project_key/global, category, canonical_topic) 聚类；
        聚合出现次数、跨会话数、累计额外消耗的 burn tokens、所有原始人类原话证据切片；
  输出：CLI `sf distill` 呈现人类一眼有感的《过去 30 天人机交互澄清与可导出 Stage 清单》：
        - 按 4 大类分组（协作红线 / 隐性上下文 / 个人 SOP / 工具路由）
        - 每条附：人类摘要 + 出现频次/会话数 + 额外多烧的 Token + 原始发言证据 + 推荐导出目标（L1/L2/L3）
```

### 10.3 SQLite 新增 1 张受控标注缓存表

```sql
CREATE TABLE IF NOT EXISTS interaction_verdicts (
  episode_id          TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL,
  project_key         TEXT,
  user_turn_id        TEXT NOT NULL,
  prompt_version      TEXT NOT NULL,     -- 升级 Prompt 时可按版本重跑，不重复花钱
  model_id            TEXT NOT NULL,
  category            TEXT NOT NULL,     -- boundary | domain_context | human_sop | tool_routing | one_off | chatter
  scope               TEXT NOT NULL,     -- project | global
  canonical_topic     TEXT NOT NULL,
  human_summary       TEXT NOT NULL,
  export_target       TEXT NOT NULL,     -- L1_RULE | L2_SKILL | L3_HOOK | NONE
  draft_content       TEXT NOT NULL,
  confidence          REAL NOT NULL,
  evidence_json       TEXT NOT NULL,     -- 保留 userText + prevContext + followupBurnTokens 快照
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_iv_cat_topic ON interaction_verdicts(category, canonical_topic);
CREATE INDEX IF NOT EXISTS idx_iv_proj ON interaction_verdicts(project_key, category);
```

### 10.4 CLI 新增 2 个核心命令（立即可跑本机 30 天真实数据）

1. **`sf interactions [--project <key>] [--days 30] [--tag friction|boundary_cue|sop_cue|tool_cue|domain_cue|rework] [--limit 30]`**
   - **纯确定性（0 LLM 成本，毫秒级）**：直接从 `trace.db` 抽出人类可读的「高价值人机交互回合流」，展示 `[时间] [项目] [标签] 你的原话 + 上下文动作 + 返工/额外消耗`，让你先肉眼验收 Stage 0 切分和初筛准不准。
2. **`sf distill [--project <key>] [--days 30] [--max-episodes 80] [--refresh] [--dry-run]`**
   - 跑完 Stage 0 → Stage 1（命中 `interaction_verdicts` 缓存直接复用，未命中批量调本机 flash 模型，每批 12 条并发低成本）→ Stage 2 聚类；
   - 输出人类真正想看的 **《人机交互澄清与可导出受控 Stage 报告》**（按 `协作红线` / `隐性上下文` / `个人 SOP` / `工具路由` 四块呈现，每条可直接接 `sf inspect-ep <episode_id>` 看完整对话现场）。

---

## 11. v0.3 产品形态定型：三层生命周期归宿（破解「不通用」与「毕业即流失」）

> **定型洞察（2026-11-24）**：并非所有高价值人机澄清都该进入永久规范/Stage。像「代支付走新配置 `security_and_refund`，别改老安心退改」这类对齐信息，属于**需求开发期的强上下文**——上线即过期，不应污染仓库永久 `AGENTS.md`；但在 1~2 周的开发期内，它需要在跨会话、跨 Agent（Pi / Claude / Codex）、跨前后端仓、派子代理时随时作为统一对齐手册输入，避免反复澄清与降智。

### 11.1 正交二维模型：生命周期归宿 (`AssetTier`) × 内容语义 (`InteractionCategory`)

| 生命周期归宿 (`tier`) | TTL（寿命） | 复用范围 | 核心使命 | 导出形态 |
| :--- | :--- | :--- | :--- | :--- |
| **`feature_brief`**<br>（Tier 1 · 需求活手册） | **短期（几天 ~ 2 周）**<br>需求上线即归档 | **跨会话 / 跨 Agent / 跨关联仓**，绑定当前需求 | 消除需求开发期的跨工具失忆与反复澄清（高频刚需，随每个新需求持续生长） | 结构化 **`<feature>-BRIEF.md`**（Agent 可直接读的精炼对齐手册） |
| **`repo_rule`**<br>（Tier 2 · 仓库长期规范） | **长期（数月 ~ 永久）** | 单仓库长期生效 | 固化不随需求消亡的架构事实、命名规范、避坑与模块契约 | 仓库 `AGENTS.md` / `.cursor/rules` / 模块 Hook |
| **`global_stage`**<br>（Tier 3 · 个人通用 Stage） | **永久 · 跨所有项目** | 全局通用（不限仓库/Agent） | 固化个人研发方法论、协作红线、通用 SOP/Skill 脚本与工具路由 | 全局 `AGENTS.md` / 全局 `SKILL.md + scripts/` / 全局 Hook |

### 11.2 领域与存储增量升级
- `InteractionEpisode` 补充 `gitBranch?: string`，为自动归属同一需求提供天然锚点（如 `feature/UFIIP-2025-96740470/...`）。
- `InteractionVerdict` 补充 `tier: "feature_brief" | "repo_rule" | "global_stage" | "none"` 与 `featureKey?: string`（仅 `feature_brief` 时填充简洁需求标识）。
- `interaction_verdicts` 表安全增量迁移新增 `tier`、`feature_key` 两列，Prompt 升级至 `v0.3.0`。
- Stage 0 净化：过滤编排器/机器人回执消息（`Mid-run steering from the parent orchestrator:`、`[@...]` 机器人回执、`**本次结果：VERIFY_FAIL`、`根因已定位。按规约 NEED_HUMAN`），保证输入 100% 为真人交互。

### 11.3 新增核心命令：`sf brief`（需求开发对齐手册编译器）
- **`sf brief [--project <key>] [--feature <keyword>] [--days 14] [--max-episodes 60] [--out <path.md>] [--save] [--refresh]`**
- 将指定范围的 `feature_brief` 条目（及可选关联的仓库核心红线）编译成一份**零废话、可直接注入任何 Agent / 子代理的《需求开发对齐手册 (`BRIEF.md`)》**，固定包含四块结构化内容：
  1. 本需求红线与禁止触碰（Do Not Touch）
  2. 已对齐的业务与配置事实（Aligned Context & Decisions）
  3. 联调 / 调试 / 发版与验收约定（Integration & Delivery）
  4. 原话证据溯源索引（`ep:xxxx`）
- 同时 `sf distill` 主报告改为**先按三层归宿分栏**（`Tier 1 需求活手册` / `Tier 2 仓库长期规范` / `Tier 3 个人通用 Stage`），再标注类别与建议导出目标。
