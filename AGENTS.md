# Vigil — 项目协作与架构红线

本项目是面向 Coding Agent 的实时可观测与执行诊断伴生工具（“Agent 心电监护仪”）。

## 不可逾越的架构红线（六边形架构）

1. **依赖方向严格向内**：
   - `src/domain/**` 是纯领域内核：**严禁** import `src/adapters/**`、`src/app/**` 或任何 Node I/O 模块（`node:fs`, `node:net`, `node:child_process` 等）。
   - `src/ports/**` 仅定义端口接口与 DTO，只能引用 `src/domain/types.ts`。
   - `src/adapters/**` 实现 `src/ports/**`，可以引用外部 I/O、SDK 或日志格式。
   - `src/app/**` 负责应用编排与入口组装（Composition Root）。
2. **三层数据严格隔离（防模型漂移）**：
   - Layer 1 (`FactEvent`)：不可变原子事实，append-only。
   - Layer 2 (`SessionProjection` / `Episode` / `RuleAlert`)：纯确定性算法投影，严禁依赖任何 LLM。
   - Layer 3 (`SemanticAnnotation`)：外挂概率性批注，只能贴标签，严禁覆写 Layer 1/2 状态，且必须经过内核 `verifyAnnotation` 反查校验。
3. **代码质量与仓库规范**：
   - 全程 TypeScript `strict: true`，ESM（`NodeNext` 相对路径带 `.js` 扩展名）。
   - **严禁在 `main` 分支直接开发**：开始任何新功能、重构或缺陷修复前，必须先从最新 `main` 切出独立功能分支（`feat/<topic>` / `fix/<topic>` / `refactor/<topic>`），确保 `main` 始终保持可随时发布的干净状态；验收确认后再合回 `main`。
   - 严禁擅自执行 `git commit` 或 `git push`。
   - 改动完成后必须通过 `npm run typecheck` 和对应 `npx vitest run`。
4. **发版与 Sparkle 更新日志规范**：
   - 每次发版前必须先在仓库根目录 `CHANGELOG.md` 归档对应版本的 `## [<版本号>] — YYYY-MM-DD（简短主题）` 章节（写明新增与修复内容），再在 `macos/` 目录执行 `mcak release <版本号>`。
   - `mcak release` 默认强制校验并内嵌 `<description>` 到 `appcast.xml`（缺日志直接报错中止）；发版后需同时确认线上 `appcast.xml` 包含 `edSignature` 与 `<description>`。

## 自举棘轮边界治理（Hot / Cold 增量约定）

- 本仓库通过 `.agentpulse/rules.json` 的 6 条零误报红线自举守卫六边形分层与热/冷路径边界（全仓棘轮单测强制 `0` 违规），**禁止大规模存量重命名**。
- 仅面向新增或拆分模块启用轻量命名约定：
  - **`*.hot.ts` / `*Hot*.swift`**（`<5ms` Hook、`<1ms` IPC 帧、`<=1s` 尾随热路径）：严禁静态引入 `node:sqlite`、`*.cold.ts`、`live-daemon.ts` 或重型工坊服务。
  - **`*.cold.ts`**（后台挖掘、离线复盘、SQLite 聚合审计、CLI 报表）：仅允许由 CLI 按需动态 `await import()`、后台子进程或低频冷却调度器调用，严禁被热路径静态引用。
