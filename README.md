<p align="center">
  <img src="assets/brand/vigil-logo-macos.png" width="136" alt="Vigil — Coding Agent 桌面监护与运行时安全层" />
</p>

<h1 align="center">Vigil</h1>

<p align="center">
  <strong>你的 Coding Agent 桌面实时监护与运行时安全层</strong><br />
  macOS 灵动岛实时监护 · 7 款 Agent 统一审批与因果拓扑 · 0-Token 语义防作弊验真 · /btw 旁路问答 · 本地 OTLP 遥测
</p>

<p align="center">
  <a href="https://github.com/cheney12138/vigil/releases/latest">
    <img src="https://img.shields.io/github/v/release/cheney12138/vigil?style=flat-square&color=10b981&label=Release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20Universal-111827?style=flat-square" alt="macOS 14+ Universal" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D%2022.5-339933?style=flat-square" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/Agents-7%20Supported%20%2B%20OTLP-0ea5e9?style=flat-square" alt="7 Coding Agents + OTLP" />
</p>

<p align="center">
  <a href="#30-秒安装上手">30 秒安装</a> ·
  <a href="#核心能力与真实界面">核心界面</a> ·
  <a href="#支持的-7-款-coding-agent-与玉守双轨手办">7 款 Agent 与玉守手办</a> ·
  <a href="#高频自定义规则速查研发--运维">自定义规则速查</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/cheney12138/vigil/issues/new">提 Issue / 反馈</a>
</p>

<p align="center">
  <img src="assets/readme/notch-approval-hero.png" width="760" alt="Vigil 灵动岛多 Agent 实时监护、前置安全审批与扁平遥测瓦片" />
</p>

---

## 为什么需要 Vigil？

当你同时开着 **Claude Code、Codex、Antigravity、Pi** 等多个本地 Agent 并行开发时，真正消耗心力的往往不是写 Prompt，而是下面四件事：

- **多窗并发切不过来，子代理卡死看不见** — 开着 3 个仓库、十几个并发子任务，谁在干活、谁在等审批、谁卡在命令里？Vigil 常驻 MacBook 顶部刘海，收起态仅显低噪状态指示，展开即见全新扁平遥测瓦片、极简 OLED 主/子因果拓扑与钉住长任务标签，并支持 **`/btw` 旁路问答**在不打断主 Agent 的前提下随时确认进展。
- **怕模型“自作主张”闯祸或并发踩踏** — 擅自 `git push -f`、把 `feature/dev` 直接合进 `master`、`rm -rf`、发版部署或误打线上变更。Vigil 在 `PreToolUse` 阶段前置硬拦截或弹灵动岛二次审批（支持按项目**黑名单排除**，自动脱敏 `grep` / `echo` / `-m` 引号内检索词），并在高危操作与关键节点自动拍摄零污染私有 Git 快照（`refs/vigil/checkpoints/*`），支持并发同伴保护下的无损回滚。
- **口头宣称“改完了”，其实漏任务、没跑测试甚至削弱断言** — Vigil 用 **0-Token 本地确定性内核**对账真实 `git diff` 与校验退出码，结合 **AST 语义级测试防篡改检测**、**跨 Worktree/跨 Agent 接口契约冲突雷达**与**清单完备性闸门（Checklist Completion Gate）**，自动拦下漏做计划项、删测试/弱断言和接口签名失配。
- **长会话越聊越慢、僵尸 Skill 吃光首轮上下文** — 零云端建立本地 SQLite 账本（`~/.smartflow/trace.db`）并内置本机回环 **OTLP 接收器（`127.0.0.1:12138`）**；按真实缓存命中率与换窗审计提醒减负，自动扫描本机 30 天 0 读取的僵尸 Skill 与冗余规则，一键可逆归档瘦身。

---

## 核心能力与真实界面

### 1. 极简 OLED 因果拓扑 & 外部父子任务树总览

在灵动岛卡片内原地切入主/子 Agent 实时拓扑（支持「树 / DAG」切换与 `Esc` 秒返回）：采用零漂移行内结构化树轨与 100% 不透明单通实色连线，按分支状态精准高亮运行中或异常节点，自动拆解单节点耗时与跨代理验真状态；外部父子任务工作区的「全部」页签也采用单手办父子树形总览，点击任意子任务直跳对应子页签。

<p align="center">
  <img src="assets/readme/notch-topology-tree.png" width="760" alt="Vigil 极简 OLED 主/子 Agent 实时因果拓扑树" />
</p>

### 2. 3 秒语义级交付验真、清单闸门与 `/btw` 旁路问答

每次 Agent 宣称完成后，Vigil 自动核对真实工作区 `git diff`、AST 测试断言质量与末次校验结果，直出「已验证通过 / 改动后未重测 / 漏项未完」回执；清单完备性闸门跨轮次追踪被插话打断或遗漏的多步计划，支持 `Stop` 钩子温和打回或卡片一键追问；底栏支持原地切换 **`/btw` 旁路流式问答**与 `⌘V` 粘贴截图插话/评论，不打断正在奔跑的主任务。

<p align="center">
  <img src="assets/readme/notch-qa-and-hygiene.png" width="760" alt="Vigil 交付验真回执与 /btw 旁路交互底栏" />
</p>

### 3. 安全与防浪费拦截：4 大直觉分区、自动护栏与 Hook 审计

设置面板收拢为「**灵动岛与提醒 / 安全与防浪费拦截 / 省时与规则清理 / 工具与运行**」四大直觉分区。在 **「安全与防浪费拦截」** 中开箱提供 5 条推荐命令门禁、代码禁写红线、提交前契约检查、规则按项目黑名单排除、本机 Hook 体检，以及基于 Trace 账本与影子演练的自动护栏（防空转挂死、漏做清单提醒、防作弊与裁判防篡改）。

<p align="center">
  <img src="assets/readme/settings-rules-workbench.png" width="840" alt="Vigil 安全与防浪费拦截工作台与自动护栏成效" />
</p>

### 4. 省时与规则清理：耗能分析、换窗审计与僵尸 Skill 消融

无需外接云端，首次启动自动在本地建立 `~/.smartflow/trace.db` 汇总 7 款 Agent 历史会话：按 7/14/30 天透视 Token 与花费、缓存命中率、会话换窗采纳效果与拦截省时统计；内置 **30 天本机清理体检**，精确找出 0 读取僵尸 Skill 与可转为 0-Token 拦截的机械规则，支持一键可逆归档。

<p align="center">
  <img src="assets/readme/settings-cost-audit.png" width="840" alt="Vigil 省时与规则清理 — 消耗分析与省时统计" />
</p>

### 5. 规则管理与经验沉淀：按项目隔离、一键落地

Vigil 会将高频纠偏、重复踩坑与多步工作流沉淀为待审建议，按「**拦截规则 / 工作流 Skill / 文本提示**」与所属项目隔离展示，支持回放正反命中样例与按需微调，一键写入 `.agentpulse/rules.json`、`SKILL.md` 或 `AGENTS.md`，启用后仅对目标项目生效、不污染其他仓库。

<p align="center">
  <img src="assets/readme/settings-experience-assets.png" width="840" alt="Vigil 规则管理与待审建议按项目隔离视图" />
</p>

---

## 30 秒安装上手

> **系统要求**：macOS 14+（**Universal 通用包，同时支持 Apple Silicon 与 Intel**） · `Node.js >= 22.5`（使用内置 `node:sqlite`，零 C++ 原生编译依赖；自动识别 Homebrew、`nvm`、`fnm`、`mise`、`volta`、`asdf`）。

1. **下载安装包**：前往 [GitHub Releases](https://github.com/cheney12138/vigil/releases/latest) 下载最新 `Vigil-*.dmg`，将 `Vigil.app` 拖入 `/Applications`。
2. **首次启动放行（Beta 暂未走 Apple 公证）**：如遇 macOS Gatekeeper 提示「无法验证开发者」，在终端执行一次：
   ```bash
   xattr -dr com.apple.quarantine /Applications/Vigil.app
   ```
3. **开箱自动完成初始化**：
   - `Vigil.app` 已内置完整纯 ESM Node 守护进程，首次打开自动拉起守护进程并扫描本地历史会话，建好 `~/.smartflow/trace.db`；
   - 打开 **设置 → 「工具与运行」** 一键接入本机已安装的 Coding Agent Hook，也可按需开启内置回环 **OTLP 接收器（`127.0.0.1:12138`）** 承接标准 OpenTelemetry 实时遥测；
   - 内置 **Sparkle 2 自动更新**（默认每小时后台静默检查，新版本弹窗内嵌中文更新日志、一键原地升级，也可从菜单栏点「检查更新…」）。

---

## 支持的 7 款 Coding Agent 与「玉守」双轨手办

全部 7 款接入 Agent 统一启用生肖白玉小兔 **「玉守」双轨视觉体系**：灵动岛使用 `64×64` 点对点锐利 8 帧像素动画（运行态播放专属动作、待机态轻呼吸眨眼，隐藏或减弱动效时 0 CPU）；设置页「工具与运行」展示对应 `90pt` 3D 展示柜手办（另有通用「玉守」素体兜底未来新工具与 OTLP 接入 Agent）：

<table>
  <thead>
    <tr>
      <th align="center" width="150">3D 手办 · 64px 像素</th>
      <th align="left" width="175">Agent</th>
      <th align="left" width="205">接入方式</th>
      <th align="left">核心能力</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_claude-code.png" height="58" alt="Claude Code 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/02_claude_64.png" height="44" alt="Claude Code 玉守 64px 像素" />
      </td>
      <td><strong>Claude Code</strong><br /><sub>暖陶云肩 · 莲灯</sub></td>
      <td>原生 Hook（<code>PreToolUse</code> / <code>PermissionRequest</code> / <code>Stop</code>）+ OTLP</td>
      <td>灵动岛直批 &amp; 问答、清单完备性打回、前置门禁、语义防作弊验真、耗能透视</td>
    </tr>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_codex.png" height="58" alt="Codex 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/03_codex_64.png" height="44" alt="Codex 玉守 64px 像素" />
      </td>
      <td><strong>Codex</strong><br /><sub>玄墨鎏金星环 · 目镜</sub></td>
      <td>原生 Hook + 会话尾随 + OTLP</td>
      <td>灵动岛直批、清单完备性打回、前置门禁、语义防作弊验真、耗能透视</td>
    </tr>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_antigravity.png" height="58" alt="Antigravity 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/01_antigravity_64.png" height="44" alt="Antigravity 玉守 64px 像素" />
      </td>
      <td><strong>Antigravity (AGY)</strong><br /><sub>彩虹编织冬帽</sub></td>
      <td>本地 Trace + <code>PreToolUse</code> / <code>PostToolUse</code> / <code>PreInvocation</code> Hook</td>
      <td>多代理 Swarm 因果拓扑、前置拦截与文件避坑纸条、原窗口跳转（可选辅助功能）</td>
    </tr>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_copilot.png" height="58" alt="GitHub Copilot 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/07_copilot_64.png" height="44" alt="GitHub Copilot 玉守 64px 像素" />
      </td>
      <td><strong>GitHub Copilot CLI</strong><br /><sub>黑白银半盔 · 围巾</sub></td>
      <td>原生 Hook</td>
      <td>工具生命周期监控、前置硬拦截红线、交付验真</td>
    </tr>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_pi.png" height="58" alt="Pi 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/04_pi_64.png" height="44" alt="Pi 玉守 64px 像素" />
      </td>
      <td><strong>Pi</strong><br /><sub>怀抱三色鲁班方块</sub></td>
      <td>原生扩展（<code>agent-pulse-beacon.ts</code>）</td>
      <td>实时心跳、灵动岛直批、无头父子任务树总览、清单打回、并发文件冲突雷达</td>
    </tr>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_workbuddy.png" height="58" alt="WorkBuddy 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/05_workbuddy_64.png" height="44" alt="WorkBuddy 玉守 64px 像素" />
      </td>
      <td><strong>WorkBuddy</strong><br /><sub>薄荷翡翠耳机</sub></td>
      <td>原生 Hook</td>
      <td>灵动岛直批、前置门禁、交付验真、耗能透视</td>
    </tr>
    <tr>
      <td align="center">
        <img src="macos/Resources/agent_mascot_dsh.png" height="58" alt="DeepSeek Harness 玉守 3D 手办" />
        <img src="assets/brand/yushou-px64-masters/06_dsh_64.png" height="44" alt="DeepSeek Harness 玉守 64px 像素" />
      </td>
      <td><strong>DeepSeek Harness (DSH)</strong><br /><sub>青花海浪云肩 · 小鲸</sub></td>
      <td>原生 Hook</td>
      <td>灵动岛直批、前置门禁、交付验真</td>
    </tr>
  </tbody>
</table>

---

## 高频自定义规则速查（研发 & 运维）

打开 **设置 → 安全与防浪费拦截 → 拦截规则 → + 新建规则**，修改立即热生效，对全部已接入 Agent 统一生效（支持「全局生效 + 指定项目黑名单排除」或「仅指定项目」，也可直接编辑 `~/.agentpulse/rules.json`）：

| 适用场景 | 推荐动作 | 匹配命令正则 |
| :--- | :--- | :--- |
| **禁止磁盘格式化 / 底层写盘（`mkfs` / `dd`）** | 直接拦截 / 弹窗确认 | `\b(?:mkfs(?:\.[a-z0-9_-]+)?\b\|dd\b[^\n]*\bof=)` |
| **Kubernetes 变更审批** | 弹窗确认 | `\bkubectl\s+(?:apply\|delete\|patch\|scale\|rollout\|drain\|cordon)\b` |
| **Terraform 线上变更审批** | 弹窗确认 | `\bterraform\s+(?:apply\|destroy\|import)\b` |
| **破坏性 SQL 拦截** | 直接拦截 | `\b(?:DROP\|drop)\s+(?:TABLE\|table\|DATABASE\|database)\b\|\b(?:TRUNCATE\|truncate)\s+(?:TABLE\|table)\b` |
| **禁止强推覆盖远端历史**（推荐模板已内置） | 直接拦截 | `\bgit\s+push\b[^\n]*(?:--force\b\|--force-with-lease\b\|-f\b)` |

> 提示：策略引擎会对 `grep` / `rg` / `echo` / `printf` 引号内的搜索词及 `-m` / `--notes` 说明文字自动脱敏，不会把 `tail log | grep "git push"` 误判为执行 `git push`，同时严格扫描 `$(...)`、反引号和 `bash -c` 等真实嵌套执行。

---

## 架构与本地开发

Vigil 采用严格依赖向内的**六边形架构**与三层数据隔离：
- **Layer 1（`FactEvent`）**：不可变原子事实流，append-only。
- **Layer 2（`src/domain/**`、`packages/policy/src/**`、`packages/smartflow-core/domain/**`）**：100% 纯确定性算法，零 Node I/O、零 LLM 依赖（由 `npm run check:purity` 门禁守卫）。
- **Layer 3（`SemanticAnnotation`）**：可选按需 / 红警语义解读层与 `/btw` 只读旁路问答，严禁覆写 Layer 1/2 事实状态。

```bash
# 1. 安装并构建 TypeScript Monorepo（daemon + policy + smartflow，零第三方运行时依赖）
npm install
npm run build

# 2. 运行架构纯度检查与全部单元测试
npm run check:purity
npm test

# 3. 本地构建、固定证书签名并平滑重启 macOS 灵动岛 App（macOS 14+ / XcodeGen + mcak）
cd macos && mcak dev

# 4. 运行 Swift 单测
swift test --package-path macos

# 5. 回放黑匣子时间线
npm run replay -- trace --last 30m
```

---

## 反馈与共创

试用中遇到任何误报、漏报、Agent 适配问题，或希望补充新的运维 / 研发护栏模板，欢迎直接提交 [GitHub Issue](https://github.com/cheney12138/vigil/issues/new)（也可在 Vigil 设置左下角一键点 **「提 Issue ↗」**）。
