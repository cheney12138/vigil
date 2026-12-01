# Milestone 1 开发计划与并行任务书

## 共享契约（由主 Agent 锁定，Worker 严禁修改）
- `src/domain/types.ts`
- `src/ports/index.ts`
- `package.json`, `tsconfig.json`, `AGENTS.md`

## 并行任务拆解（文件所有权严格互斥）

### Track A (`m1-domain`)：纯领域内核与状态机
- **独占目录**：`src/domain/{action-classifier,lifecycle-fsm,episode-projector,anomaly-engine,session-engine,index}.ts`、`tests/domain.test.ts`
- **核心交付**：
  1. `classifyAction(tool, args)` & `normalizeErrorFingerprint(text)`（覆盖 `cd ... && ...` 复合命令与 Swift/TS/Python/Java/Go 常见工具）
  2. `LifecycleFSM`、`EpisodeProjector`、`AnomalyEngine`（5 大 L1 规则 + `shouldTriggerL2` + `verifyAnnotation`）
  3. `SessionEngine`（消费 `FactEvent[]` 输出完整 `SessionProjection`）
  4. `tests/domain.test.ts` 全分支单元测试

### Track B (`m1-pi-adapter`)：Pi JSONL 适配器 & NoOp 降级诊断器
- **独占目录**：`src/adapters/pi-jsonl/{parser,session-discovery,index}.ts`、`src/adapters/diagnoser/noop-diagnoser.ts`、`tests/pi-adapter.test.ts`
- **核心交付**：
  1. Pi v3 JSONL 解析与 active branch 重建（处理 `session`/`message`/`toolCall`/`toolResult`/`compaction`/`branch_summary`/`model_change`）
  2. 精准提取 `durationMs`、`edit.details.diff` 变更行数、错误文本指纹源、以及容错跳过损坏行
  3. 本机 `~/.pi/agent/sessions/` 会话扫描器（按修改时间/工具数筛选长会话）
  4. `NoOpDiagnoserAdapter`（纯确定性模板生成兜底 `SemanticAnnotation` 与纠偏药方）
  5. `tests/pi-adapter.test.ts` 单元测试

### Track C (`m1-cli-app`)：应用层编排 & 离线回放报告 CLI
- **独占目录**：`src/app/{replay-service,report-formatter,cli}.ts`、`tests/replay-app.test.ts`
- **核心交付**：
  1. `ReplayService`（纯端口注入编排：`EventIngestionPort` + `SessionEngine` + `SemanticDiagnoserPort`）
  2. `ReportFormatter`（终端高可读诊断报告：健康灯总览、阶段时间轴卡片、L1 异常证据链、文件修改热力、兜底纠偏药方 + `--json` 模式）
  3. `cli.ts`（`list [--limit N]` 与 `replay <path> [--json] [--verbose]`）
  4. `tests/replay-app.test.ts`（面向 Ports 的 Mock 测试）

## 集成验收标准（主 Agent 执行）
1. `npm run typecheck` 零错误
2. `npm test` 全部单元测试通过
3. 架构依赖红线扫描：`src/domain/` 零非法 import
4. 使用本机 3 份真实 Pi 长会话日志运行 `npm run replay`，人工核验阶段切分可读性、异常识别准确率与误报情况
