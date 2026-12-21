# Milestone 11.1 并行任务书 — 钉钉 Stream 零门槛双向守护与固定按钮干预

> **前置依赖**：简陋只读 Webhook 通道清理已完成；本任务书配套需求见 [PRD_M11.md](./PRD_M11.md) 第一部分。  
> **编排原则**：**「Stage 0 契约锁定 → Stage 1 三路互斥并行 → Stage 2 两路跨栈并行 → Stage 3 端到端实机联调与全量验收」**。全程严禁擅自 `git commit` / `git push`；所有单测必须使用临时目录与 Mock WebSocket / 进程桩，严禁误杀本机真实进程或污染 `~/.agentpulse/`。

---

## 一、执行拓扑图（4 阶段 · 文件所有权严格互斥）

```mermaid
flowchart LR
  S0["Stage 0 · 线性\n共享 DTO / 4 场景动作契约 / Relay 协议\n(主控独占)"]

  T1A["Stage 1 · Track 1A\n纯领域 4 场景卡片构造器\n+ 固定按钮状态机 + 止损模板\n(Hydrogen 并行)"]
  T1B["Stage 1 · Track 1B\n本机安全子进程中断器\n(PID 复核 + SIGINT→SIGTERM)\n(Hydrogen 并行)"]
  T1C["Stage 1 · Track 1C\n极轻无状态云端 Relay 服务端\n(1~2 条钉钉 WS + 配对码路由)\n(Hydrogen 并行)"]

  T2A["Stage 2 · Track 2A (TS)\nRelay/Direct 双模桥接 +\nNotifyCoordinator & Daemon 4 场景接线\n(Hydrogen 并行)"]
  T2B["Stage 2 · Track 2B (Swift)\nSwift 协议同步 +\n15 秒扫码配对 UI & 双模式切换\n(Hydrogen 并行)"]

  FIN["Stage 3 · 线性验收\n全量 TS/Swift/Purity 门禁 +\n真机钉钉 4 场景卡片闭环实测\n(主控验收)"]

  S0 --> T1A
  S0 --> T1B
  S0 --> T1C
  T1A --> T2A
  T1B --> T2A
  T1C --> T2A
  S0 --> T2B
  T2A --> FIN
  T2B --> FIN
```

---

## 二、不可逾越的安全与架构红线

1. **六边形纯度（`npm run check:purity` 0 违例）**：
   - `src/domain/**` 严禁 `node:*`、I/O 或外层引用；所有 4 场景判定、固定止损文案模板、按钮显隐计算、一次性 `outTrackId` 消费校验全部为纯确定性函数。
2. **进程中断铁律（绝不误杀无辜进程）**：
   - 仅允许向经 `process-probe` 锁定、且实时二次复核 `pid + command` 仍匹配、**不属于**宿主 IDE/终端/系统守护进程（严格黑名单 + `cwd` 归属校验）的子进程发送信号；
   - 严格先 `SIGINT` 等待 `2000ms` 观察退出，未退再 `SIGTERM`，**严禁**默认 `SIGKILL (-9)`。
3. **Relay 零数据留存与防串号红线**：
   - Relay 内存/KV 仅保存 `pairingCode → { deviceId, expiresAt }`、`dingUserId → deviceId`、`outTrackId → { deviceId, dingUserId, expiresAt }`；**严禁持久化任何项目名、命令摘要、源码或对话内容**；
   - 配对码 6 位随机数字、5 分钟过期、一次性作废；设备连接须校验 `deviceToken`（HMAC/随机 32 字节密钥，本地 `0o600` 持久化）；
   - 钉钉单卡回调严格在 **≤1.2s** 内 ACK，耗时本机动作（杀进程 / 回滚）先 ACK「处理中…」再异步调卡片更新 API 刷新终态。
4. **移除自由打字插话入口**：
   - 钉钉机器人入站文本仅响应 3 条确定性短指令：`绑定 <6位码>`、`状态`、`解绑`（以及自建直连模式的 `绑定` / `测试`），不再将任意文本作为 `soft_inject` 塞给运行中 Agent。

---

## 三、分阶段任务拆解与验收标准

### Stage 0（线性 · 主控独占）：锁定领域 DTO、端口与双模/Relay 协议

- **独占文件**：
  - `src/domain/types.ts`
  - `src/domain/remote-notify.ts`
  - `src/ports/notifier.ts`
  - `src/ports/live.ts`
- **任务明细**：
  1. 扩展 `DingtalkStreamConfig`（100% 向后兼容旧磁盘 JSON）：
     - `mode: 'shared_relay' | 'direct_byob'`（默认 `'shared_relay'`；若历史配置已填 `clientId + clientSecret`，反序列化自动兼容回落 `'direct_byob'`）；
     - `relayUrl?: string`（默认官方 Relay WSS 地址，支持环境变量/自托管覆写）；
     - `deviceId?: string`、`deviceToken?: string`（自动生成的本机鉴权凭证，展示时强制脱敏）；
     - `boundUserNick?: string`、`boundAt?: number`、`connectionState?: 'disconnected' | 'connecting' | 'connected' | 'pairing'`；
     - `stalledAlertThresholdSec: number`（默认 `90`，范围 `30..600`）。
  2. 锁定 4 场景卡片枚举与固定动作枚举：
     - `DingtalkCardScene = 'stalled_command' | 'red_alert' | 'approval_pending' | 'wave_failed'`
     - `DingtalkCardAction = 'allow' | 'deny' | 'hard_brake' | 'kill_stalled_process' | 'hard_brake_and_kill' | 'snooze_5m' | 'inject_preset_fix' | 'dismiss' | 'rollback_wave' | 'ack_only'`
  3. 锁定 IPC 配对交互消息（`src/ports/live.ts`）：
     - Client → Server：`dingtalk_pairing_start`（申请 6 位配对码）、`dingtalk_pairing_unbind`（解除绑定）；
     - Server → Client：`dingtalk_pairing_status`（`state`, `pairingCode?`, `expiresAt?`, `inviteQrUrl?`, `boundUserNick?`, `connected`, `error?`）。
  4. 锁定 Relay ↔ Daemon WSS JSON 帧协议契约（写入 `src/ports/notifier.ts` 注释与类型）：
     - `register_device` / `request_pairing` / `pairing_completed` / `deliver_card` / `update_card` / `card_callback` / `card_callback_ack` / `ping/pong`。
- **Stage 0 验收**：`npm run check:purity && npm run typecheck` 全绿。

---

### Stage 1（三路严格互斥并行 · Hydrogen）

#### Track 1A：纯领域 4 场景卡片引擎、固定按钮状态机与止损模板
- **独占文件**：
  - `src/domain/dingtalk-card-action.ts`
  - `tests/domain/dingtalk-card-action.test.ts`（新建）
  - `tests/domain/remote-notify.test.ts`
- **任务明细**：
  1. 升级 `formatDingtalkGuardCardParams(input)`：基于单张万能模板 `VigilGuardCard v2` 的 3 按钮槽位（`btn1/2/3Visible/Label/Action/Style`），按 `scene` 确定性生成对应按钮组合（含高危不可逆隐藏 `allow`、无健康锚点/有同伴冲突隐藏 `rollback_wave`、无 `pid` 且无 Hook 宿主降级按钮文案）。
  2. 新增 `resolvePresetStopLossPrompt(alertCode, context)`：为 `loop_breaker`、`file_conflict`、`contract_conflict`、`evidence_tamper`、`stalled_command` 提供精准、短小、确定性的自动注入提示文案（全脱敏）。
  3. 升级 `DingtalkCardActionStore`：记录 `scene`、关联 `waveId` / `stalledPid` / `stalledCommand` / `alertCode` / `fingerprint`、按场景差异化 TTL（审批 120–300s、卡死/告警 20m、交付异常 2h）、支持 `markSettledByDesktop(key)` 覆盖审批与卡死恢复/波次关闭的反向消卡。
  4. 升级 `evaluateOutboundNotifyPolicy`：全部 4 类高信噪比场景统一支持 `sendDingtalkStream` 判定；`long_wave_settled` 仅在 `failed === true` 或命中 M10 高危隐患时触发手机卡片（绿灯完工默认不推）。
- **验收**：`npm run check:purity && npx vitest run tests/domain/dingtalk-card-action.test.ts tests/domain/remote-notify.test.ts`。

#### Track 1B：本机安全子进程精准中断器（全 7 宿主通用）
- **独占文件**：
  - `src/adapters/process-probe/process-interruptor.ts`（新建）
  - `src/adapters/process-probe/index.ts`（仅导出辅助校验函数，不破坏现有探测行为）
  - `tests/adapters/process-interruptor.test.ts`（新建）
- **任务明细**：
  1. 实现 `SafeProcessInterruptor`：入参 `{ pid, expectedCommand?, cwd?, graceMs = 2000 }`。
  2. 执行前二次实机复核（防 PID 复用误杀）：
     - 读当前 `ps` 确认该 `pid` 仍存在且不是当前 Daemon / 宿主 IDE（`Cursor`/`Antigravity`/`Code`/`Claude`/`Electron`/`launchd`/`Terminal`/`iTerm2`/`zsh` 登录 shell）等禁止列表；
     - 复核命令行关键字或 `cwd` 与告警快照一致；不匹配立即拒绝并返回 `{ ok: false, code: 'pid_mismatch_or_exited' }`。
  3. 优雅中止流程：先发 `SIGINT`，每 200ms 轮询存活至 `graceMs`；若仍存活再发 `SIGTERM` 并再等待 1000ms；返回结构化结果 `{ ok, signalUsed, alreadyExited, detail }`。
  4. 单测使用隔离的 `node -e "setInterval(()=>{}, 10000)"` 子进程验证 `SIGINT` 中断、`SIGTERM` 降级、禁止进程名拒绝、PID 已退出幂等返回。
- **验收**：`npx vitest run tests/adapters/process-interruptor.test.ts tests/adapters/process-probe.test.ts`。

#### Track 1C：极轻无状态云端 Relay 服务 + 官方卡片模板 Schema 资产
- **独占文件**：
  - `relay/dingtalk-relay/`（新建独立轻量包：`package.json`, `src/server.ts`, `src/dingtalk-upstream.ts`, `src/router.ts`, `tests/relay-router.test.ts`, `README.md`）
  - `docs/templates/vigil-guard-card-v2.schema.json`（新建：钉钉卡片平台标准模板结构说明与变量清单）
- **任务明细**：
  1. 实现零数据库、纯内存/可选 KV 的无状态 `RelayRouter`：
     - 维护 `pairingCodes`（6 位随机码，5 分钟过期，一次消费）、`userToDevice`、`trackToRoute`（带 TTL 回收）、单设备日/月调用计数软限流（防刷爆免费 1 万次/月配额）；
     - 收到钉钉入站文本 `绑定 <6位码>` → 校验通过后建立 `senderStaffId ↔ deviceId` 映射、向该用户回推确认消息并通知本机 Daemon `pairing_completed`；支持 `解绑` 与 `状态`；
     - 收到本机 `deliver_card` / `update_card` → 使用服务端持有的官方 `ClientID / ClientSecret / CardTemplateID` 调钉钉 OpenAPI，绑定 `outTrackId → deviceId`；
     - 收到钉钉卡片回调 `/v1.0/card/instances/callback` → 按 `outTrackId` 精确路由至对应 `deviceWs`，若本机离线则 1s 内直接回卡片「本机 Vigil 未在线，请回电脑处理」；若本机超时（>1.1s）先返回过渡态并允许本机稍后异步更新。
  2. 提供 `Dockerfile` / 单进程 Node 22 启动脚本与 `README.md`（写清环境变量：`DINGTALK_CLIENT_ID`, `DINGTALK_CLIENT_SECRET`, `DINGTALK_CARD_TEMPLATE_ID`, `DINGTALK_ORG_INVITE_URL`, `RELAY_PORT`）。
  3. 全套本地 Mock 集成测试：模拟 2 台本机 Daemon + 1 个 Relay + 模拟钉钉 Stream，验证 A/B 双用户完全隔离、零串号、配对过期拒收、设备断线优雅提示、配额软限流生效。
- **验收**：`cd relay/dingtalk-relay && npm test`（或根 Vitest 跑 `relay/dingtalk-relay/tests/relay-router.test.ts`）。

---

### Stage 2（两路跨栈互斥并行 · Hydrogen）

#### Track 2A（TS）：双模传输桥接 + Daemon 4 场景全链路接线
- **独占文件**：
  - `src/adapters/notifier/dingtalk-relay-bridge.ts`（新建）
  - `src/adapters/notifier/dingtalk-stream-bridge.ts`
  - `src/adapters/notifier/notify-config-store.ts`
  - `src/app/daemon/notify-coordinator.ts`
  - `src/app/live-daemon.ts`
  - `src/adapters/ipc/unix-socket-server.ts`
  - `tests/adapters/dingtalk-stream-bridge.test.ts`
  - `tests/adapters/dingtalk-relay-bridge.test.ts`（新建）
  - `tests/app/m11-dingtalk-scenarios.test.ts`（新建）
- **任务明细**：
  1. 实现 `DingtalkRelayBridge`（实现同一 `DingtalkStreamBridgePort`）：自动生成并持久化 `deviceId/deviceToken`，建立带指数退避重连的 WSS 连接，支持 `requestPairing()`、`unbind()`、`sendGuardCard()`、`updateCardResolved()` 与 1.2s 快 ACK 回调分发。
  2. 升级 `DingtalkStreamBridge`（BYOB 直连模式）同步支持 4 场景万能卡片与快 ACK；入站文本收口为仅响应 `绑定 / 测试 / 状态 / 解绑`（移除自由文本 `soft_inject`）。
  3. `NotifyCoordinator` 根据 `config.dingtalkStream.mode` 自动挂载 `DingtalkRelayBridge` 或 `DingtalkStreamBridge`；将 `onStalledOrRedAlert`、`onInteractionPending`、`onWaveSettled(failed/M10 risk)` 全部路由到 4 场景互动卡片，并在卡死自愈/波次结束/桌面审批时触发反向消卡。
  4. `LiveDaemon` 接入全部固定按钮动作处理器：
     - `kill_stalled_process` → 调用 `SafeProcessInterruptor` + 写入对应 `soft_inject`；
     - `hard_brake_and_kill` → 杀卡死进程 + 写 `hard_brake`；
     - `snooze_5m` → 延长该指纹冷却 300s；
     - `inject_preset_fix` → 写入 `resolvePresetStopLossPrompt`；
     - `rollback_wave` → 调用 `checkpointTracker.rollbackWave`（含安全快照与同伴冲突保护）；
     - `dismiss` / `ack_only` → 归档冷却。
  5. 接入 IPC `dingtalk_pairing_start` / `dingtalk_pairing_unbind` 并广播 `dingtalk_pairing_status`。
- **验收**：`npm run check:purity && npm run typecheck && npm run build && npx vitest run tests/adapters/dingtalk-stream-bridge.test.ts tests/adapters/dingtalk-relay-bridge.test.ts tests/app/m11-dingtalk-scenarios.test.ts tests/live-daemon-wiring.test.ts`。

#### Track 2B（Swift）：协议同步 + 15 秒零配置绑定设置页 UI
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`
  - `macos/Sources/AgentPulseNotch/State/PulseStore.swift`
  - `macos/Sources/AgentPulseNotch/Views/Settings/SettingsView.swift`
  - `macos/Tests/AgentPulseProtocolTests/Phase7NotifyTests.swift`
  - `macos/Tests/AgentPulseProtocolTests/Phase7RemoteApprovalTests.swift`
- **任务明细**：
  1. `ProtocolModels.swift` 同步新增 `DingtalkStreamConfig` 双模字段（`mode`, `relayUrl`, `boundUserNick`, `stalledAlertThresholdSec`）及 IPC 消息 `dingtalkPairingStart` / `dingtalkPairingUnbind` / `dingtalkPairingStatus`。
  2. `PulseStore.swift` 维护配对状态（`pairingCode`, `pairingExpiresAt`, `inviteQrUrl`, `streamConnected`, `boundUserNick`）并提供 `startDingtalkPairing()` / `unbindDingtalk()` 方法。
  3. 重做设置页「离开电脑时远程通知 → 钉钉 Stream 双向守护」UI（极简 3 步零负担）：
     - 顶部双模式分段切换：**「一键共享机器人（推荐）」** | **「自带机器人直连」**；
     - **共享模式视图**：未绑定时展示清晰 2 步卡片（① 扫码加入 Vigil 守护组织 → ② 点「生成配对码」拿到 6 位大号等宽数字码，手机私聊机器人发送 `绑定 XXXXXX`）；已绑定时仅展示一行绿灯状态（`已连接 · 已绑定 <昵称>` + `发测试卡` + `解绑`），极其克制；
     - **直连模式视图**：折叠收纳 `Client ID / Secret / 卡片模板 ID`，附「一键复制标准模板 JSON」按钮；
     - 保留 4 场景勾选胶囊（审批挂起 / 命令卡死阻塞 / 红灯告警冲突 / 交付翻车与防作弊）与勿扰时段。
  4. 严格通过 `P1SwiftUIHygieneTests`（严禁禁用修饰符与内部黑话）。
- **验收**：`swift test --package-path macos --filter "Phase7NotifyTests|Phase7RemoteApprovalTests|ProtocolDecodingTests|P1SwiftUIHygieneTests"`。

---

### Stage 3（线性 · 主控验收与真机联调）

1. **全量回归门禁**：
   - `npm run check:purity && npm run typecheck && npm run build`
   - `npm run test:pulse && npm run test:smartflow`
   - `swift test --package-path macos`
2. **本机重启与端到端实测（4 场景真机验收）**：
   - 部署 / 本地拉起 Relay + 钉钉免费组织真实机器人 + 官方 `VigilGuardCard v2` 模板；
   - `launchctl kickstart -k gui/501/com.agentpulse.daemon` + `cd macos && mcak dev`；
   - 真机手机钉钉逐一验证：
     - [ ] 15 秒扫码配对 → 自动显示「已绑定」并收到验收卡；
     - [ ] 构造挂起命令（`sleep 300`）→ 手机收到卡死卡片 → 点「中断命令」→ 1.2s 内原地刷新终态，实机子进程已退出且写入换路提示；
     - [ ] 触发高危告警/冲突 → 点「注入止损」与「紧急刹车」→ 下次工具调用按预期拦截/注入；
     - [ ] 触发待审批 → 在电脑灵动岛点允许 → 手机卡片自动置灰为「已在桌面端处理」；
     - [ ] 触发测试改弱翻车波次 → 点「撤回本波改动」→ 工作区安全还原且生成 `safety-*` 快照。
3. 更新 [ROADMAP.md](./ROADMAP.md) 勾选 M11.1 完成态。
