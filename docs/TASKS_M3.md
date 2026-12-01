# Milestone 3 开发计划与并行任务书

## M3 核心目标
将 AgentPulse 从“离线回放 CLI”升级为 **毫秒级实时监听后台 Daemon**：
1. 零侵入增量尾随 `~/.pi/agent/sessions/**/*.jsonl`；
2. 提供极薄、只读、零干扰的 Pi 心跳扩展 `extensions/pi/agent-pulse-beacon.ts`，补齐思考中/跑长命令/卡弹窗/`agent_settled`/子会话归属；
3. 暴露面向 M4 SwiftUI 灵动岛与终端 `watch` 的 **Unix Domain Socket NDJSON 双向总线**；
4. 提供开箱即用的 `daemon`、`watch`、`install-pi-beacon` 三个 CLI 子命令。

## 共享契约（由主 Agent 锁定，Worker 严禁修改）
- `src/domain/**`
- `src/ports/index.ts`、`src/ports/live.ts`

## 并行任务拆解（文件所有权严格互斥）

### Track A (`m3-jsonl-tailer`)：Pi JSONL 增量尾随监听适配器
- **独占文件**：
  - `src/adapters/pi-jsonl/live-tailer.ts`
  - `tests/pi-live-tailer.test.ts`
- **严禁触碰**：仓库内其他所有文件

### Track B (`m3-ipc-and-beacon`)：Unix Domain Socket NDJSON 总线 + Pi 只读心跳扩展
- **独占文件**：
  - `src/adapters/ipc/unix-socket-server.ts`
  - `src/adapters/ipc/unix-socket-client.ts`
  - `src/adapters/ipc/index.ts`
  - `extensions/pi/agent-pulse-beacon.ts`
  - `tests/ipc-and-beacon.test.ts`
- **严禁触碰**：仓库内其他所有文件

### Track C (`m3-daemon-watch`)：LiveDaemon 实时编排 + 实时终端 `watch` 看板 + CLI 集成
- **独占文件**：
  - `src/app/live-daemon.ts`
  - `src/app/live-watch-renderer.ts`
  - `src/app/cli.ts`
  - `tests/live-daemon.test.ts`
- **严禁触碰**：`src/domain/*`, `src/ports/*`, `src/adapters/*`, `extensions/*`, `package.json`, `tsconfig.json`
