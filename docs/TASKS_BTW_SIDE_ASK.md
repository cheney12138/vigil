# 任务拆解书：灵动岛旁路 `/btw` 轻量问答（Side-Channel Ask）

> **对应 PRD**：[PRD_BTW_SIDE_ASK.md](./PRD_BTW_SIDE_ASK.md)  
> **已拍板决策**：`1A`（免配 HTTP 直连 + 复制降级）、`2A`（3 协议 SSE 流式 + 随时取消）、`3A`（单波内存最多 3 轮追问）、`4A`（已结束/无底栏卡片轻巧「问一句」微按钮按需展开）、`5A`（用户主动发起 `/btw` 时，即使 `llm.enabled == false` 仍允许复用本机自动发现凭证直连并标明来源）。

---

## 一、锁定跨层接口契约（所有 Worker 严格遵守，禁止私自改名或删改字段）

### 1.1 纯领域契约（`src/domain/btw-context.ts` & `src/domain/index.ts`）
```ts
export const BTW_MAX_PROMPT_CHARS = 8000;
export const BTW_MAX_HISTORY_TURNS = 3;

export interface BtwEphemeralTurn {
  readonly question: string;
  readonly answer: string;
  readonly createdAt: number;
  readonly modelLabel?: string;
}

export interface BtwContextInput {
  readonly wave: WorkWave;
  readonly session?: SessionProjection;
  readonly turns?: readonly TurnProjection[];
  readonly question: string;
  readonly history?: readonly BtwEphemeralTurn[];
  readonly repoStatSnippet?: string;
  readonly maxChars?: number;
}

export interface BtwContextPack {
  readonly waveId: string;
  readonly sessionId: string;
  readonly agentType: string;
  readonly statusSummary: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly estimatedChars: number;
  readonly includedSections: readonly string[];
  readonly truncated: boolean;
  readonly redactedCount: number;
  readonly fallbackPrompt: string;
}

export type BtwAskErrorCode =
  | 'no_credentials'
  | 'llm_disabled_by_policy'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'auth_failed'
  | 'quota_or_upstream'
  | 'wave_not_found'
  | 'empty_question';

export interface BtwAskUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens?: number;
}

export interface BtwAskResult {
  readonly requestId: string;
  readonly waveId: string;
  readonly ok: boolean;
  readonly answer?: string;
  readonly channel?: 'http_direct' | 'copy_fallback';
  readonly modelLabel?: string;
  readonly source?: string;
  readonly latencyMs?: number;
  readonly usage?: BtwAskUsage;
  readonly errorCode?: BtwAskErrorCode;
  readonly userMessage?: string;
  readonly fallbackPrompt?: string;
  readonly redactedCount?: number;
}

export function redactBtwSecrets(text: string): { readonly text: string; readonly redactedCount: number };
export function trimBtwHistory(
  history: readonly BtwEphemeralTurn[] | undefined,
  maxTurns?: number,
): readonly BtwEphemeralTurn[];
export function buildBtwContextPack(input: BtwContextInput): BtwContextPack;
```

### 1.2 LLM 适配器契约（`src/adapters/diagnoser/`）
- `llm-http-client.ts`:
  - `LlmCompletionRequest` 新增可选 `readonly signal?: AbortSignal;`
  - `LlmHttpError` 新增可选 `readonly isCancelled?: boolean; readonly isTimeout?: boolean;`
  - 新增 `export interface LlmStreamRequest extends LlmCompletionRequest { readonly onDelta?: (delta: string) => void; }`
  - 新增 `export async function callLlmCompletionStream(req: LlmStreamRequest): Promise<LlmCompletionResponse>`：
    - 统一支持 `openai-completions`、`openai-responses`、`anthropic-messages` 三协议 `stream: true` SSE 增量解析，并兼容忽略 `stream: true` 直接返回 JSON 的服务端。
    - 联合支持 `req.signal` 与 `timeoutMs`（默认 `20_000`），区分用户取消（`isCancelled: true`）与超时（`isTimeout: true`）。
    - 全部异常消息经 `scrubSecretFromText` 脱敏。
- `llm-config-manager.ts`:
  - 新增 `resolveActiveBtwEndpoint(): ResolvedLlmEndpoint | undefined`：按决策 `5A` 不受 `this.enabled == false` 阻拦，按既有优先级解析本机可用凭证（显式 `assetReview` / `diagnosis` 绑定 → CLI 覆写 → 自定义 `vigil-config` → 环境变量 → 偏向 `flash`/本地代理的 Pi profile → `claude:settings` → `codex-config` → `pi-models-json` → `cc-switch`），要求 `apiKey` 非空或 `authHeaderMode === 'none'` / 本地回环代理。
- `usage-ledger.ts`:
  - `KNOWN_REASON_MAP` 注册 `'btw_side_ask'`（`label: '灵动岛旁路提问'`，`triggerNote: '仅主动输入 /btw 或点击「问一句」时触发'`）。

### 1.3 IPC 线协议契约（TS `src/ports/live.ts` ↔ Swift `ProtocolModels.swift`）
- **Client → Daemon**:
  - `btw_ask`: `{ type: 'btw_ask', requestId: string, waveId: string, sessionId: string, question: string, history?: BtwEphemeralTurn[] }`
  - `btw_ask_cancel`: `{ type: 'btw_ask_cancel', requestId: string, waveId?: string }`
- **Daemon → Client**:
  - `btw_ask_chunk`: `{ type: 'btw_ask_chunk', requestId: string, waveId: string, seq: number, delta: string }`
  - `btw_ask_result`: `{ type: 'btw_ask_result', requestId: string, waveId: string, ok: boolean, answer?: string, channel?: string, modelLabel?: string, source?: string, latencyMs?: number, usage?: { promptTokens: number, completionTokens: number, cacheHitTokens?: number }, errorCode?: string, userMessage?: string, fallbackPrompt?: string, redactedCount?: number }`

---

## 二、分波并行任务与严格文件所有权

### Wave 1（3 路并行，文件零重叠）
| Worker | 独占文件 | 交付验收 |
| :--- | :--- | :--- |
| `btw-domain` | `src/domain/btw-context.ts`（新）、`src/domain/index.ts`、`tests/domain/btw-context.test.ts`（新） | `npm run check:purity` + 领域单测全绿 |
| `btw-llm-adapter` | `src/adapters/diagnoser/llm-http-client.ts`、`src/adapters/diagnoser/llm-config-manager.ts`、`src/adapters/diagnoser/usage-ledger.ts`、`tests/adapters/llm-http-btw.test.ts`（新） | 3 协议 SSE + 取消/超时 + 免配解析 + 账本单测全绿 |
| `btw-macos-protocol` | `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`、`macos/Sources/AgentPulseNotch/State/PulseStore.swift`、`macos/Tests/AgentPulseProtocolTests/BtwProtocolAndStoreTests.swift`（新） | 双向编解码 + 单波 3 轮内存状态机 + 防折叠联动 + `swiftc -parse` 通过 |

### Wave 2（2 路并行，文件零重叠）
| Worker | 前置依赖 | 独占文件 | 交付验收 |
| :--- | :--- | :--- | :--- |
| `btw-daemon-ipc` | `btw-domain` + `btw-llm-adapter` | `src/ports/live.ts`、`src/adapters/ipc/unix-socket-server.ts`、`src/app/daemon/btw-coordinator.ts`（新）、`src/app/live-daemon.ts`、`tests/app/btw-coordinator.test.ts`（新） | 零污染验证、并发取消、滑窗限流、30ms chunk 节流、降级与单测全绿 |
| `btw-macos-ui` | `btw-macos-protocol` | `macos/Sources/AgentPulseNotch/Views/BtwSideAskStrip.swift`（新）、`macos/Sources/AgentPulseNotch/Views/WaveCardView.swift`、`macos/Tests/AgentPulseProtocolTests/BtwSideAskUITests.swift`（新） | `dockLeadingModeSlot` 原地模式切换、`/btw ` 前缀识别、外部任务隐藏公开警示、已结束卡片轻按钮按需展开、锚定浮条与 580×540pt 离屏测试 |

### Wave 3（独立验证与收尾）
| Worker | 职责 |
| :--- | :--- |
| `btw-verifier` | 审阅全部 diff、验证架构纯度 + TS 全量编译与单测 + Swift 全量单测、`mcak dev` 重编重启 Vigil、`launchctl kickstart` 重载本地守护进程，并确认 `docs/ROADMAP.md` 与 `docs/PRD_BTW_SIDE_ASK.md` 状态收口 |
