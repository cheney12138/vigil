# Milestone 11 产品需求文档（PRD）— 钉钉 Stream 零门槛双向守护 & 同核轻量开源 CLI

> **版本定位**：Vigil `v0.5` 核心双主线  
> **执行顺序**：先完成 **M11.1（钉钉 Stream 零门槛双向守护）**，验收稳定后再执行 **M11.2（同核轻量开源 CLI 外放）**。  
> **配套任务书**：[TASKS_M11_1.md](./TASKS_M11_1.md) · [TASKS_M11_2.md](./TASKS_M11_2.md)

---

## 第一部分：M11.1 钉钉 Stream 零门槛双向守护与固定按钮干预

### 1.1 背景与核心痛点

当前 Vigil 的远程通知模块存在三大结构性缺陷：
1. **只读 Webhook 毫无行动价值**：飞书 / 企业微信 / 钉钉自定义群 Webhook 只能发只读 Markdown，人在手机上看到「卡死」或「测试被改弱」依然只能干瞪眼或跑回电脑前处理。**（已决定彻底移除全部简陋只读 Webhook 接入。）**
2. **钉钉 Stream 配置门槛过高**：现行方案要求每个用户自建企业应用、复制 `Client ID / Client Secret`、到钉钉卡片平台手画一张带约定变量的模板并抄写 `cardTemplateId`，95% 的普通用户会被第一步劝退。
3. **仅覆盖审批单场景，且「打断」打不断已挂起命令**：
   - 目前只有 `approval_pending` 发互动卡片，真正高频且高价值的 **命令卡死阻塞、红灯死循环/跨 Agent 契约冲突、长任务翻车/M10 隐蔽作弊** 均未覆盖；
   - 现有 `hard_brake` 只能等 **下一次工具调用** 才在 `PreToolUse` Hook 中拦截，面对已经 CPU 0% 挂死的子进程无能为力。

### 1.2 产品目标与非目标

**目标（Must Have）**：
- **15 秒零配置复用同一个官方机器人**：用户无需进入钉钉开放平台、无需配置卡片模板、无需填写 `ClientSecret`；同时保留「自带机器人直连」作为零云端备选。
- **高信噪比触发（宁缺毋滥）**：在桌盯屏由灵动岛接管绝不打扰；仅在离桌 / 长时间无人处理 / 真需拍板或止血时推送，且**每张卡片必带能立即改变本机状态的固定按钮**。
- **固定按钮覆盖 4 大核心场景**：暂不做手机端自由打字插话（执行过程中自由插入容易失控且体验重），统一收口为 **每张卡片 2~3 个确定性固定按钮**，点完 1.2s 内原地刷新终态并与桌面端双端消卡。
- **补齐本机物理中断能力**：对 `process-probe` 锁定到的卡死子进程直接发送安全的 `SIGINT → SIGTERM` 信号，实现 **全 7 宿主 + OTLP 通用的一键解卡**。

**明确非目标（Out of Scope for M11.1）**：
- 不支持手机端自由打字向运行中 Agent 实时插话（移除既有自由文本 `soft_inject` 入口，保留纯确定性 `绑定 <配对码>` / `状态` / `解绑` 三个短指令）；
- 不支持多企业 ISV 应用市场上架流程（无大陆企业主体前提下，先用「免费组织 + 无状态 Relay」跑通，协议层预留 `corpId` 多租户字段方便未来无缝切换 ISV）；
- 不保留飞书 / 企业微信 / 钉钉旧群 Webhook 通道。

---

### 1.3 架构核心：共享机器人 Relay 拓扑与「50 连接上限」边界

```mermaid
flowchart LR
  subgraph Users["N 台用户本机 (1 ~ 5,000 人)"]
    D1["用户 A 本机\nVigil Daemon"]
    D2["用户 B 本机\nVigil Daemon"]
    DN["用户 N 本机\nVigil Daemon"]
  end

  subgraph Relay["Vigil 极轻无状态 Relay (云端单实例 / CF Worker)"]
    R["路由表: dingUserId / outTrackId ↔ deviceWs\n持有官方唯一 ClientID / Secret / CardTemplateID\n不落盘代码与对话正文"]
  end

  subgraph DingTalk["钉钉开放平台 (官方免费组织 · 上限 5,000 人)"]
    DT["钉钉 Stream 网关\n(仅 Relay 占 1~2 条 WS 连接)\n+ OpenAPI 发卡 / 更新卡"]
  end

  D1 <-->|"自建 WSS 长连接 (配对码鉴权)"| R
  D2 <-->|"自建 WSS 长连接 (配对码鉴权)"| R
  DN <-->|"自建 WSS 长连接 (配对码鉴权)"| R
  R <-->|"1~2 条官方 Stream WS (永不触碰 50 上限)"| DT
```

**关键架构说明**：
1. **为什么不受钉钉 50 条 WebSocket 上限限制？**
   - 钉钉限制的是「连向钉钉开放平台」的 Stream WebSocket 数量（默认 50 条）且多连接会随机负载均衡；
   - 引入 Relay 后，**永远只有云端 Relay 自己连钉钉（1~2 条连接）**；所有用户本机连的是 Relay 自己的 WSS 端点，单台轻量节点即可稳定承载数千空闲长连接，并按 `userId` / `outTrackId` 精确点对点路由，彻底杜绝串号与 `ClientSecret` 泄露。
2. **免费标准版组织的真实容量与配额策略**：
   - 组织人数上限：**5,000 人**；API 限频：**20 QPS**；免费调用额度：**10,000 次 / 自然月**（发卡 + 原地更新终态各 1 次 ≈ 每张有效卡片 2 次调用）。
   - 限流保护：Relay 对单设备实施软限流（默认单用户每日 ≤ 40 张卡片、每月 ≤ 600 次调用）并严格禁止推送绿灯日常通知；超出免费共享额度或有强内网隐私需求的用户，在设置页一键切回 **「自带机器人直连模式（BYOB）」**（零 Relay、1 万次/月独享）。
3. **双接入模式协议同构**：
   - `mode: 'shared_relay'`（默认推荐）：用户扫码加入官方「Vigil 守护小队」免费组织 → 打开 Vigil 设置页自动展示一次性 `6 位配对码`（5 分钟有效）→ 手机钉钉私聊「Vigil 玉守」机器人发送 `绑定 839201` → 15 秒绑定成功并收到带测试按钮的验收卡片。
   - `mode: 'direct_byob'`（进阶/隐私）：直接填自己的 `Client ID / Client Secret / CardTemplateID`（提供一键复制标准卡片 Schema JSON 引导），本机直连钉钉 Stream，零云端中转。

---

### 1.4 推送时机与 4 大场景 × 固定按钮规格

**全局静默铁律**：
- 桌面端在桌活跃时（`presence === 'active'`），**绝不推卡**（审批挂起仅在显式开启「在桌超时兜底」如 `≥30s` 未理时才推）；
- 夜间勿扰时段（`quietHours`）严格拦截；同指纹冷却（`cooldownSec`）严格去重；
- 正常绿灯完工默认**不推手机**（只记录或走可选 macOS 系统通知）。

| 场景 ID (`scene`) | 触发条件（确定性） | 卡片头色 / 标题 | 固定按钮（最多 3 个） | 点击后本机确定性执行动作 |
| :--- | :--- | :--- | :--- | :--- |
| **`stalled_command`**<br>命令卡死 / 长阻塞 | 离桌或活跃超时；`process-probe` 判定 `waiting_io_or_input` / `cpu_spin_runaway`（默认卡住 `≥90s`），或工具步静默无进展超阈值 | 橙红 · `命令卡住 · <项目名>` | 1. **`中断命令`** (`kill_stalled_process`)<br>2. **`急停任务`** (`hard_brake_and_kill`)<br>3. **`再等 5 分钟`** (`snooze_5m`) | ① 校验目标 `pid` 仍存活且命令行指纹匹配安全子进程白名单（绝不杀 IDE/宿主/系统进程）→ 发 `SIGINT`，等 2s 未退再 `SIGTERM` → 同时向该会话写入固定模板 `soft_inject`（告知模型命令因卡死被中断，改用非阻塞参数或先诊断根因）；若无精确 `pid` 则降级写入 `soft_inject` 并如实回执；<br>② 执行 ① + 写入 `hard_brake` 拦停后续工具调用；<br>③ 延长该指纹冷却时间 5 分钟。 |
| **`red_alert`**<br>红灯护栏 / 冲突 | 离桌触发红灯护栏：死循环撞墙（`loop_breaker`）、跨 Agent 同文件写冲突、M10.2 导出契约破坏冲突、危险改动熔断 | 红色 · `高危告警 · <项目名>` | 1. **`紧急刹车`** (`hard_brake`)<br>2. **`注入止损`** (`inject_preset_fix`)<br>3. **`忽略本次`** (`dismiss`) | ① 写入 `hard_brake`，下次工具调用硬拒并停住本轮；<br>② 按 `alertCode` 从纯领域固定模板表选取对应止损提示写入 `soft_inject`（冲突→“暂停改写冲突文件并先同步最新契约”；死循环→“禁止重复同命令，先输出根因诊断”；爆改→“收敛改动半径，仅修改目标文件”）；<br>③ 记录已忽略并进入指纹冷却。 |
| **`approval_pending`**<br>审批挂起 | Agent 触发 Hook 审批/护栏确认；离桌 `≥5s` 或在桌 `≥30s` 未处理 | 琥珀 · `等待确认 · <项目名>` | 1. **`允许本次`** (`allow`，高危不可逆自动隐藏)<br>2. **`拒绝`** (`deny`)<br>3. **`紧急刹车`** (`hard_brake`) | 驱动 `InteractionBroker.handleResponse` 放行/拒绝；`hard_brake` 同时写入急停指令；严禁远程 `always_allow`。 |
| **`wave_failed`**<br>交付翻车 / M10 防作弊 | 离桌且长波次（`≥minWaveDurationSec`）结束时命中 **M10.1 测试断言改弱/删用例**、**零验真收工** 或 **验证失败** | 红色 · `交付异常 · <项目名>` | 1. **`撤回本波改动`** (`rollback_wave`)<br>2. **`仅标已阅`** (`ack_only`) | ① 调用 `checkpointTracker.rollbackWave` 安全回退本波变更（仅当存在可用健康锚点且无并发同伴冲突时展示按钮；回退前强制再拍 `safety-*` 安全快照，回电脑仍可一键撤销回退）；<br>② 原地归档卡片为「已阅」。 |

**本机能力宿主矩阵（诚实透明，UI 标注明确）**：
- `kill_stalled_process`（中断卡死子进程）& `rollback_wave`（零污染 Git 撤回）：**7/7 宿主 + OTLP 全支持**；
- `hard_brake` & `inject_preset_fix`（自动拦截/注入）：**Antigravity / Claude Code / Codex / Copilot** 4 大主力 Hook 宿主全支持（未来补齐 DSH/WorkBuddy）；无 Hook 宿主在卡片回执中明确提示“已记录，需宿主下次支持 Hook 时生效”或隐藏不支持的按钮。

---

### 1.5 单张万能卡片模板规范（`VigilGuardCard v2`）

全局只需在钉钉卡片平台发布 **唯一 1 张** 高级版互动卡片模板，通过 `cardParamMap`（全部 `string`）驱动 4 大场景与终态切换：

| 变量名 | 说明 | 示例值 |
| :--- | :--- | :--- |
| `sceneTag` | 场景徽章（红/橙/灰样式切换） | `命令卡死` / `高危告警` / `等待确认` / `交付异常` |
| `title` | 脱敏标题（≤80 字符） | `命令卡住 · agentBuild` |
| `subtitle` | 宿主 + 分支/耗时摘要（≤80 字符） | `claude-code · 已卡住 2m 10s (CPU 0%)` |
| `body` | 纯文本脱敏摘要（≤240 字符，严禁源码/密钥） | `项目：agentBuild\n命令：mtdev query ...\n原因：进程静默挂起` |
| `statusText` | 底部状态提示 / 点击后的执行回执 | `✅ 已终止卡死进程 PID 41203 并注入换路提示` |
| `resolved` | `'false'` 展示按钮区，`'true'` 隐藏全部按钮 | `'false'` / `'true'` |
| `btn1Visible` / `btn1Label` / `btn1Action` / `btn1Style` | 按钮槽位 1（主动作） | `'true'` / `'中断命令'` / `'kill_stalled_process'` / `'danger'` |
| `btn2Visible` / `btn2Label` / `btn2Action` / `btn2Style` | 按钮槽位 2（次动作） | `'true'` / `'急停任务'` / `'hard_brake_and_kill'` / `'warning'` |
| `btn3Visible` / `btn3Label` / `btn3Action` / `btn3Style` | 按钮槽位 3（弱动作） | `'true'` / `'再等 5 分钟'` / `'snooze_5m'` / `'default'` |

**回调时效与安全红线**：
- 按钮回调必须在 **≤1.2s** 内 ACK（若 `kill_stalled_process` 或 `rollback_wave` 预计耗时 >600ms，先立即 ACK `statusText: '正在执行…'`，完成后异步调用 `PUT /v1.0/card/instances` 刷新终态）；
- 所有卡片 `outTrackId` 一次性消费、带场景 TTL（审批 2–5m、卡死/告警 20m、交付异常 2h）、强制校验 `userId` 绑定归属、桌面处理后反向消卡；
- 出站文案全程过 `redactOutboundSummary`，绝不把源码 diff、Token、密码发到云端 Relay 或钉钉。

---

## 第二部分：M11.2 同核轻量开源 CLI 外放（`vigil`）

### 2.1 背景与目标

Vigil 经过 M1–M10 演进，最稀缺的三项确定性资产全部沉淀在零外部 UI 依赖的六边形内核中：
1. **0-Token 跨宿主确定性门禁（`guard`）**
2. **全工作区零污染私有 Git 黑匣子（`snap`）**
3. **30 天实测僵尸 Skill & 指令文件消融体检（`ablate`）**

大量 Linux / 服务器 / CI 用户及不愿安装 macOS 常驻 App 的开发者，需要一个 **`npx vigil-cli <cmd>` 5 秒零配置可跑** 的开源轻量命令行工具，与 macOS 灵动岛旗舰壳形成「同核双形态」漏斗。

### 2.2 核心子命令面（极简 3+1 命令，严禁功能膨胀）

| 命令 | 核心能力 | 复用现有内核（零重写） |
| :--- | :--- | :--- |
| **`vigil guard`** | `init`（一键为当前项目的 Claude Code / Codex / AGY / Copilot 挂上确定性 PreToolUse 护栏）<br>`check`（CI / pre-commit 静态跑 M10.1 AST 测试防篡改 + 代码禁写规则 + 密钥扫描，发现高危直接非零退出）<br>`status`（查看当前生效规则与近 7 天拦截计数） | `src/domain/semantic-test-audit.ts`<br>`src/domain/secret-guard.ts`<br>`src/app/hooks/unified-hook-pipeline.ts`<br>`packages/policy/` |
| **`vigil snap`** | `capture [label]`（拍零污染私有 Git 快照，绝不碰 `.git/index` 与 `git log`）<br>`list`（列出最近锚点与文件改动摘要）<br>`diff <id>`（查看相对工作区的精准差异）<br>`rollback <id>`（先拍 `safety-*` 快照再安全还原）<br>`undo`（无损撤销上一次回滚） | `src/adapters/git-ground-truth/wave-checkpoint.ts`<br>`src/domain/flight-recorder.ts` |
| **`vigil ablate`** | `scan [--days 30]`（0-Token 扫描本机全局与当前项目 Skills / `AGENTS.md` / `CLAUDE.md` 的首轮常驻 Token 与近 30 天实际被读次数，输出红黑榜与可转硬门禁清单）<br>`archive <slug>` / `restore <slug>`（可逆移入 `~/.vigil/ablation-archive/`，绝不直接 `rm`） | `src/adapters/managed-artifacts/context-ablation-fs.ts`<br>`src/domain/context-ablation.ts` |
| **`vigil doctor`** | 一键体检本机已装 Coding Agent、Hook 挂接健康度、OTLP 端点状态与 Git 快照空间占用 | `src/app/daemon/hook-health.ts`<br>`src/adapters/otel/tool-integrations.ts` |

### 2.3 分发与架构红线

- **同仓单源（Monorepo 独立发布出口）**：严禁复制粘贴代码分叉；通过独立 CLI 入口构建（`packages/vigil-cli/` 或独立 `package.json` exports + esbuild/tsup 单文件轻量 bundle），确保 `npm` 包体积 `< 500 KB`（零 native addon、零 Electron、零 macOS 强依赖），Node `>= 22` 开箱即用。
- **彻底去业务化 & 零隐私外传**：CLI 默认 100% 离线本机运行，不内置任何个人组织/私有业务硬编码（沿用 M8.3 `ExternalTaskContext` 边界），支持 `--json` 机器可读输出以便无缝接入 GitHub Actions / GitLab CI。
