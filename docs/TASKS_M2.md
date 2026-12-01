# Milestone 2 开发计划与并行任务书

## M2 核心目标（顺应模型变强的认知翻译层 + 防漂移 L2 大脑）
让 AgentPulse 不仅在异常时止损，更能在 **全程 Healthy 的复杂长流程** 里，用极低成本的旁路 DeepSeek 模型实时产出人类 10 秒能读懂的「阶段叙事 + 改动摘要 + 关键取舍」，同时通过证据锚定、严格 JSON 校验、核心反查护栏和黄金评估集把模型漂移关在笼子里。

## 共享契约（由主 Agent 锁定，Worker 严禁修改）
- `src/domain/types.ts`（已扩展 `SemanticAnnotation.stageTitle / whatChanged / decisionNote` 与 `WorkspaceGroundTruth`）
- `src/ports/index.ts`（已新增 `GroundTruthPort`）
- `src/domain/**`（本阶段无需改动纯领域内核）

## 并行任务拆解（文件所有权严格互斥）

### Track A (`m2-llm-diagnoser`)：DeepSeek / OpenAI-Compatible L2 诊断器与证据打包器
- **独占文件**：
  - `src/adapters/diagnoser/context-packer.ts`
  - `src/adapters/diagnoser/pi-model-config.ts`
  - `src/adapters/diagnoser/openai-compatible-diagnoser.ts`
  - `src/adapters/diagnoser/index.ts`
  - `tests/llm-diagnoser.test.ts`
- **严禁触碰**：`src/domain/*`, `src/ports/*`, `src/adapters/pi-jsonl/*`, `src/adapters/diagnoser/noop-diagnoser.ts`, `src/adapters/git-ground-truth/*`, `src/app/*`
- **核心交付**：
  1. `packDiagnosisPrompt(request)`：把 `L2DiagnosisRequest` 压缩为高信噪比、带精确 `[factId]` 锚点的结构化 prompt（严格控长 <= 6000 字符），要求模型输出严格 JSON（含 `stageTitle`, `whatChanged`, `decisionNote`, `verdict`, `confidence`, `citedFactIds`, `oneLineSummary`, `steeringPrompt?`）
  2. `resolveLlmConfig(options?)`：零硬编码配置解析器（优先级：显式参数 > 环境变量 `AGENT_PULSE_LLM_*` > 读取 `~/.pi/agent/models.json` 自动寻找 `openai-completions` 类型的 DeepSeek 模型，如 `catboss` 的 `deepseek-v4.1-flash`；严禁打印或日志输出 `apiKey`！）
  3. `OpenAICompatibleDiagnoserAdapter implements SemanticDiagnoserPort`：通过原生 `fetch` 调用 `/chat/completions`，带超时控制（默认 25s）、严格 JSON/枚举解析（兼容 ```json 包裹）、异常/超时/非法响应无缝降级到 `NoOpDiagnoserAdapter` 并标 `degraded_offline`
  4. `tests/llm-diagnoser.test.ts`：注入 mock `fetch` 完整测试正常叙事、Markdown JSON 提取、超时/HTTP 错降级、非法字段降级、Pi `models.json` 解析（使用临时文件/字符串，不依赖真实网络）

### Track B (`m2-git-truth`)：只读 Git 工作区地面真值适配器
- **独占文件**：
  - `src/adapters/git-ground-truth/index.ts`
  - `tests/git-ground-truth.test.ts`
- **严禁触碰**：除上述 2 个文件外的所有文件
- **核心交付**：
  1. `GitGroundTruthAdapter implements GroundTruthPort`
  2. 只读执行 `git rev-parse --abbrev-ref HEAD`、`git status --porcelain`、`git diff --stat`（使用 `execFile` 杜绝命令注入，带超时 5s）
  3. 优雅降级：目录不存在或非 Git 仓库时返回 `{ cwd, isGitRepo: false, modifiedFiles: [], untrackedFiles: [], capturedAt }`，绝不抛未捕获异常
  4. `tests/git-ground-truth.test.ts`：用临时 git 仓库与非 git 目录完整测试

### Track C (`m2-narrative-eval`)：叙事报告升级、黄金评估基准与 CLI L2 集成
- **独占文件**：
  - `src/app/golden-eval.ts`
  - `src/app/replay-service.ts`
  - `src/app/report-formatter.ts`
  - `src/app/cli.ts`
  - `tests/fixtures/golden-sessions.ts`
  - `tests/golden-eval.test.ts`
  - `tests/replay-app.test.ts`
- **严禁触碰**：`src/domain/*`, `src/ports/*`, `src/adapters/*`
- **核心交付**：
  1. `ReplayService` 扩展可选 `groundTruth?: GroundTruthPort` 与 `maxL2Calls?: number`（默认 8，优先处理异常告警和最新核心阶段，避免 94-turn 超长会话瞬间发 100 次 LLM 请求！）
  2. `ReportFormatter` 升级「阶段叙事与变更卡片」视图：即使全程 🟢 Healthy，也清晰展示每个阶段的 `stageTitle`、`whatChanged`、`decisionNote`，以及可选的 `WorkspaceGroundTruth` 真实工作区变更对照区块
  3. 黄金评估集（`tests/fixtures/golden-sessions.ts` + `src/app/golden-eval.ts`）：4 个覆盖核心场景的黄金样本（正常扎实开发 / 无实证盲猜 / 报错死循环 / 范围漂移）+ 评分器（计算 L1 准确度 + L2 幻觉拒收率 + 叙事完整度）
  4. `cli.ts` 升级：
     - `replay <path> [--llm auto|off] [--model <id>] [--base-url <url>] [--max-llm <N>] [--with-git] [--json] [--verbose] [--no-color]`
     - `eval [--llm auto|off] [--json]`：运行黄金评估集输出抗漂移得分报告
