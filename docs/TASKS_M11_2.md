# Milestone 11.2 并行任务书 — 同核轻量开源 CLI 外放（`vigil`）

> **执行时机**：在 [TASKS_M11_1.md](./TASKS_M11_1.md) 交付验收稳定后启动；配套需求见 [PRD_M11.md](./PRD_M11.md) 第二部分。  
> **核心铁律**：**零代码复制分叉**——CLI 直接复用现有六边形内核（`src/domain/**`、`packages/policy/**`、`src/adapters/git-ground-truth/**`、`src/adapters/semantic-verification/**`、`src/adapters/managed-artifacts/**`），不引入任何 macOS 强依赖或 native addon。

---

## 一、执行拓扑图（3 阶段 · 严格文件互斥并行）

```mermaid
flowchart LR
  S0["Stage 0 · 线性\nCLI 包边界 / 命令契约 / 输出格式锁定\n(主控独占)"]

  T1A["Stage 1 · Track 1A\nvigil guard (init / check / status)\n(Hydrogen 并行)"]
  T1B["Stage 1 · Track 1B\nvigil snap (capture / list / diff / rollback / undo)\n(Hydrogen 并行)"]
  T1C["Stage 1 · Track 1C\nvigil ablate (scan / archive / restore) + doctor\n(Hydrogen 并行)"]

  T2["Stage 2 · 线性集成\n单文件轻量打包 (<500KB) +\n跨平台/CI 烟测 + README 快速上手\n(主控验收)"]

  S0 --> T1A
  S0 --> T1B
  S0 --> T1C
  T1A --> T2
  T1B --> T2
  T1C --> T2
```

---

## 二、硬性约束

1. **零 macOS 强依赖**：`packages/vigil-cli/` 构建产物必须在纯 Node.js `>=22`（macOS / Linux / CI 容器）下零报错运行，严禁调用 `osascript`、`launchctl`、macOS 私有框架或依赖 `Vigil.app` 运行。
2. **输出双轨**：所有命令默认输出简洁彩色人类可读终端摘要，加 `--json` 输出严格稳定 JSON 结构（带确定性退出码：`0` 通过、`1` 发现拦截/高危风险、`2` 参数或运行错误），可直接接入 GitHub Actions / GitLab CI / `pre-commit`。
3. **零业务硬编码**：不包含任何内部平台名称或个人路径，延续 M8.3 去耦合红线。
4. **物理安全红线**：`vigil snap` 100% 零仓库污染（临时 `GIT_INDEX_FILE` + `refs/vigil/checkpoints/*`）；`vigil ablate archive` 100% 可逆归档，绝不直接 `rm`。

---

## 三、分阶段任务拆解

### Stage 0（线性 · 主控独占）：搭建 CLI 包骨架与统一输出协议

- **独占文件**：
  - `packages/vigil-cli/package.json`（新建，`bin: { "vigil": "./dist/cli.js" }`, `engines: { "node": ">=22" }`）
  - `packages/vigil-cli/tsconfig.json`（新建）
  - `packages/vigil-cli/src/cli.ts`（命令分发入口与 `--help` / `--version` / `--json` 解析）
  - `packages/vigil-cli/src/formatter.ts`（统一终端渲染与 JSON 序列化）
- **验收**：`npm run check:purity && npm run typecheck` 通过，`node packages/vigil-cli/dist/cli.js --help` 正常输出。

---

### Stage 1（三路互斥并行 · Hydrogen）

#### Track 1A：`vigil guard`（Hook 安装 + CI 静态防作弊/密钥门禁）
- **独占文件**：
  - `packages/vigil-cli/src/commands/guard.ts`（新建）
  - `packages/vigil-cli/tests/guard.test.ts`（新建）
- **能力清单**：
  1. `vigil guard init [--tools claude,codex,agy,copilot] [--cwd <dir>]`：自动探测当前机器/项目已装 Agent 并以手术刀式 JSON 补丁挂载 Vigil 确定性 `PreToolUse` Hook（复用既有 `surgical-config-editor`）。
  2. `vigil guard check [--base HEAD] [--strict] [--json]`：针对当前 `git diff` 零 LLM 跑全套检查——**M10.1 AST 测试防篡改/断言削弱** + **密钥明文防泄露** + **项目 `.agentpulse/rules.json` 代码禁写规则**；命中高危直接 exit `1` 并打印精确 `file:line` 修复建议（可直接挂 `git pre-commit` 或 GitHub Actions）。
  3. `vigil guard status [--json]`：展示当前项目已生效规则数、已挂接宿主列表与 Hook 健康度。

#### Track 1B：`vigil snap`（零污染私有 Git 黑匣子）
- **独占文件**：
  - `packages/vigil-cli/src/commands/snap.ts`（新建）
  - `packages/vigil-cli/tests/snap.test.ts`（新建）
- **能力清单**：
  1. `vigil snap capture [label]`：调用 `GitWaveCheckpointAdapter` 拍摄零污染工作区快照（自动跳过 `node_modules`/大产物）。
  2. `vigil snap list [--limit 20] [--json]`：列出当前仓库所有黑匣子锚点（时间、标签、改动文件数）。
  3. `vigil snap diff <checkpointId>`：输出锚点与当前工作区差异汇总。
  4. `vigil snap rollback <checkpointId> [--yes]`：先强制拍 `safety-*` 安全快照再无损还原工作区。
  5. `vigil snap undo`：无损撤销最近一次回滚。

#### Track 1C：`vigil ablate` & `vigil doctor`（30 天僵尸 Skill 消融 + 体检）
- **独占文件**：
  - `packages/vigil-cli/src/commands/ablate.ts`（新建）
  - `packages/vigil-cli/src/commands/doctor.ts`（新建）
  - `packages/vigil-cli/tests/ablate-and-doctor.test.ts`（新建）
- **能力清单**：
  1. `vigil ablate scan [--days 30] [--cwd <dir>] [--json]`：扫描全局与项目 Skills / `AGENTS.md` / `CLAUDE.md` 的首轮常驻 Token 与实测读取频次，输出僵尸清单与可转硬门禁建议。
  2. `vigil ablate archive <slug>` / `vigil ablate restore <slug>`：可逆归档至 `~/.vigil/ablation-archive/` 或一键还原。
  3. `vigil doctor [--json]`：一站式体检已装 Agent、Hook 挂接健康、OTLP 端口与 Git 快照容量。

---

### Stage 2（线性 · 主控打包与跨平台烟测验收）

1. **单文件打包与体积守卫**：配置轻量 bundle（输出 `< 500 KB`），验证 `npm pack --dry-run` 仅含必需文件、零隐私/内部文档泄露。
2. **端到端黑盒烟测**：在全新临时 Git 仓库内依次跑通 `vigil snap capture → 改坏测试断言 → vigil guard check (断言 exit 1) → vigil snap rollback (恢复) → vigil guard check (断言 exit 0) → vigil ablate scan --json`。
3. **文档收口**：编写 `packages/vigil-cli/README.md`（5 秒 `npx` 上手示例 + GitHub Actions CI 片段），并更新 [ROADMAP.md](./ROADMAP.md) 勾选 M11.2 完成态。
