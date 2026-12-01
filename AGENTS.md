# AgentPulse — 项目协作与架构红线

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
   - 严禁擅自执行 `git commit` 或 `git push`。
   - 改动完成后必须通过 `npm run typecheck` 和对应 `npx vitest run`。
