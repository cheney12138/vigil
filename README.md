<p align="center">
  <img src="assets/brand/vigil-logo-macos.png" width="136" alt="Vigil — Coding Agent 桌面心电监护仪" />
</p>

<h1 align="center">Vigil</h1>

<p align="center">
  <strong>你的 Coding Agent 桌面心电监护仪与执行门禁</strong><br />
  macOS 灵动岛实时监护 · 7 款 Agent 统一审批 · 0-Token 确定性交付验真 · 跨会话耗能与经验沉淀
</p>

<p align="center">
  <a href="https://github.com/cheney12138/vigil/releases/latest">
    <img src="https://img.shields.io/github/v/release/cheney12138/vigil?style=flat-square&color=10b981&label=Release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-111827?style=flat-square" alt="macOS 14+" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D%2022.5-339933?style=flat-square" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/Agents-7%20Supported-0ea5e9?style=flat-square" alt="7 Coding Agents" />
</p>

<p align="center">
  <a href="#30-秒安装上手">30 秒安装</a> ·
  <a href="#核心能力与真实界面">核心界面</a> ·
  <a href="#支持的-7-款-coding-agent-与专属手办">支持 Agent 与手办</a> ·
  <a href="#高频自定义规则速查研发--运维">自定义规则速查</a> ·
  <a href="https://github.com/cheney12138/vigil/issues/new">提 Issue / 反馈</a>
</p>

<p align="center">
  <img src="assets/readme/notch-approval-hero.png" width="760" alt="Vigil 灵动岛多 Agent 实时监护与前置审批拦截" />
</p>

---

## 为什么需要 Vigil？

当你同时开着 **Claude Code、Codex、Antigravity、Pi** 等多个本地 Agent 干活时，真正消耗心力的往往不是写 Prompt，而是下面四件事：

- **切窗口盯进度太累** — 开了 3 个项目并行跑，不知道谁在执行、谁报错重试、谁卡在确认弹窗干等。Vigil 常驻 MacBook 顶部刘海，收起态仅显心电脉搏与状态点，展开一眼看全所有仓库。
- **怕模型“自作主张”闯祸** — 擅自 `git push -f`、把 `feature/dev` 直接合进 `master`、`rm -rf`、发版部署或运维误打线上变更。Vigil 在 `PreToolUse` 阶段前置硬拦截或弹灵动岛二次审批，且自动脱敏 `grep` / `echo` / `-m` 引号内检索词，避免误拦日常查日志。
- **说“改完了”其实没跑校验，或命令静默卡死** — Vigil 用 **0-Token 本地确定性内核**对账真实 `git diff`，3 秒给出交付验真回执；内置 4 层卡死看门狗与 `ps` 进程树活体探针，揪出死循环报错和静默挂起。
- **长会话越聊越笨、Token 账单不透明** — 基于真实缓存命中率与压缩基线提示何时 `/compact` 减负；首次启动自动扫描本地历史会话构建 `~/.smartflow/trace.db`，按项目、模型与任务透明呈现耗能透视与踩坑记忆。

---

## 核心能力与真实界面

### 1. 审批与门禁工作台：开箱 5 条推荐护栏，一键生效

默认不打扰日常开发，在 **「审批与门禁」** 中提供一键配置的 **5 条折中护栏模板**（禁止强推、禁止非 `master/main` 分支直接合入主干、远端推送确认、破坏性 Git 清理确认、发版/线上变更确认），支持按仓库/全局灵活增删，并自动体检第三方残留或冲突 Hook。

<p align="center">
  <img src="assets/readme/settings-rules-workbench.png" width="840" alt="Vigil 审批与门禁工作台" />
</p>

### 2. 3 秒交付验真与证据优先会话体检

每次 Agent 宣称完成后，Vigil 自动核对真实工作区 `git diff --numstat` 与末次校验退出码，直出「已验证通过 / 改完未校验 / 校验失败」回执；同时结合上下文水位、缓存命中率与压缩基线判断是否值得 `/compact`，不乱报红警。

<p align="center">
  <img src="assets/readme/notch-qa-and-hygiene.png" width="760" alt="Vigil 交付验真回执与会话体检" />
</p>

### 3. 耗能透视：透明看清多 Agent Token 与花费

无需外接云端，首次启动自动在本地建立 SQLite（`~/.smartflow/trace.db`）汇总多 Agent 历史会话：按 7/30 天解剖 Token 与美元消耗、缓存命中效率、Agent 占比与高耗任务拆解。

<p align="center">
  <img src="assets/readme/settings-cost-audit.png" width="840" alt="Vigil 耗能透视面板" />
</p>

### 4. 经验资产库：把踩过的坑自动沉淀为规则、Skill 与 AGENTS.md

Vigil 会把你在灵动岛上的高频实时纠偏、跨会话重复踩坑与交付验真聚类结果自动蒸馏为候选资产，支持按类型（物理拦截门禁 / 可执行 Skill / 规范手册）与项目筛选，一键沉淀到 `.agentpulse/rules.json`、`SKILL.md` 或 `AGENTS.md`，让所有 Agent 越用越懂你的团队规范。

<p align="center">
  <img src="assets/readme/settings-experience-assets.png" width="840" alt="Vigil 经验资产库与经验沉淀" />
</p>

---

## 30 秒安装上手

> **系统要求**：macOS 14+（Apple Silicon） · `Node.js >= 22.5`（用于内置 `node:sqlite`，零 C++ 原生编译依赖；自动识别 Homebrew、`nvm`、`fnm`、`mise`、`volta`、`asdf`）。

1. **下载安装包**：前往 [GitHub Releases](https://github.com/cheney12138/vigil/releases/latest) 下载最新 `Vigil-*.dmg`，将 `Vigil.app` 拖入 `/Applications`。
2. **首次启动放行（Beta 暂未走 Apple 公证）**：如遇 macOS Gatekeeper 提示「无法验证开发者」，在终端执行一次：
   ```bash
   xattr -dr com.apple.quarantine /Applications/Vigil.app
   ```
3. **开箱自动完成初始化**：
   - `Vigil.app` 已内置完整纯 ESM Node 守护进程，首次打开会自动拉起守护进程并在后台执行一次性历史会话扫描，建好 `~/.smartflow/trace.db`；
   - 打开设置 → **「Agent 接入」** 一键接入本机已安装的 Coding Agent Hook；
   - 已内置 **Sparkle 2 自动更新**（默认开启，每小时后台静默检查，有新热补丁时自动弹出更新提示窗原地升级，也可随时从菜单栏点击「检查更新…」）。

---

## 支持的 7 款 Coding Agent 与专属手办

每个接入的 Agent 在灵动岛里都有专属 3D 桌面手办（运行态自动悬浮呼吸，有双形态的均可在设置页自由切换）：

<table>
  <thead>
    <tr>
      <th align="center" width="160">专属 3D 手办</th>
      <th align="left" width="170">Agent</th>
      <th align="left" width="190">接入方式</th>
      <th align="left">核心能力</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_claude-code.png" height="60" alt="Claude Code 默认手办" />
        <img src="assets/brand/mascots/mascot_claude-code_lamp.png" height="60" alt="Claude Code 台灯工作态" />
      </td>
      <td><strong>Claude Code</strong><br /><sub>默认 / 台灯工作态</sub></td>
      <td>原生 Hook（<code>PreToolUse</code> / <code>PermissionRequest</code> / <code>Stop</code>）</td>
      <td>灵动岛直批 &amp; 问答、前置门禁、卡死看门狗、交付验真、耗能透视</td>
    </tr>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_codex.png" height="60" alt="Codex 3D 手办" />
      </td>
      <td><strong>Codex</strong><br /><sub>CLI &amp; Desktop</sub></td>
      <td>原生 Hook + 会话尾随</td>
      <td>灵动岛直批、前置门禁、交付验真、耗能透视</td>
    </tr>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_antigravity.png" height="60" alt="Antigravity 3D 手办" />
      </td>
      <td><strong>Antigravity (AGY)</strong><br /><sub>极光双翼</sub></td>
      <td>本地 Trace + <code>PreToolUse</code> Hook + 原窗口跳转</td>
      <td>实时监控、前置拦截、<code>BypassSandbox</code> 去重防双弹、一键切回原窗口（可选开启 macOS 辅助功能）</td>
    </tr>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_copilot.png" height="60" alt="GitHub Copilot 默认手办" />
        <img src="assets/brand/mascots/mascot_copilot_hover.png" height="60" alt="GitHub Copilot 悬停态" />
      </td>
      <td><strong>GitHub Copilot CLI</strong><br /><sub>默认 / 悬停工作态</sub></td>
      <td>原生 Hook</td>
      <td>工具生命周期监控、前置硬拦截红线、交付验真</td>
    </tr>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_pi.png" height="60" alt="Pi 彩色手办" />
        <img src="assets/brand/mascots/mascot_pi_mono.png" height="60" alt="Pi 单色皮肤" />
      </td>
      <td><strong>Pi</strong><br /><sub>彩色 / 单色皮肤</sub></td>
      <td>原生扩展（<code>agent-pulse-beacon.ts</code>）</td>
      <td>实时心跳、灵动岛直批、前置门禁、多 Agent 文件冲突雷达</td>
    </tr>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_workbuddy.png" height="60" alt="WorkBuddy 3D 手办" />
      </td>
      <td><strong>WorkBuddy</strong><br /><sub>办公搭档</sub></td>
      <td>原生 Hook</td>
      <td>灵动岛直批、前置门禁、交付验真、耗能透视</td>
    </tr>
    <tr>
      <td align="center">
        <img src="assets/brand/mascots/mascot_dsh.png" height="60" alt="DeepSeek Harness 默认手办" />
        <img src="assets/brand/mascots/mascot_dsh_girl.png" height="60" alt="DeepSeek Harness 切换皮肤" />
      </td>
      <td><strong>DeepSeek Harness (DSH)</strong><br /><sub>双形态皮肤可切换</sub></td>
      <td>原生 Hook</td>
      <td>灵动岛直批、前置门禁、交付验真</td>
    </tr>
  </tbody>
</table>

---

## 高频自定义规则速查（研发 & 运维）

打开 **设置 → 审批与门禁 → + 添加前置规则**，修改立即热生效，对所有已接入 Agent 统一生效（也可直接编辑 `~/.agentpulse/rules.json`）：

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
- **Layer 3（`SemanticAnnotation`）**：可选按需 / 红警语义解读层，仅贴外挂标签，严禁覆写事实状态。

```bash
# 1. 安装并构建 TypeScript Monorepo（daemon + policy + smartflow，零第三方运行时依赖）
npm install
npm run build

# 2. 运行架构纯度检查与全部单元测试
npm run check:purity
npm test

# 3. 本地构建、内嵌 daemon 并运行 macOS 灵动岛 App（macOS 14+ / XcodeGen + mcak）
cd macos && mcak dev

# 4. 运行 Swift 单测
swift test --package-path macos

# 5. 回放黑匣子时间线
npm run replay -- trace --last 30m
```

---

## 反馈与共创

试用中遇到任何误报、漏报、Agent 适配问题，或希望补充新的运维 / 研发护栏模板，欢迎直接提交 [GitHub Issue](https://github.com/cheney12138/vigil/issues/new)（也可在 Vigil 设置左下角一键点 **「提 Issue ↗」**）。
