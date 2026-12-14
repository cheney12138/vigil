# Vigil OpenTelemetry Event Contract (`OTEL_EVENT_CONTRACT`)

> **Status**: Reserved Contract (Phase 3.3 #3)  
> **TypeScript Port**: [`NormalizedAgentEvent`](../src/ports/live.ts)

## Purpose

Vigil is designed to observe heterogeneous Coding Agents (Claude Code, Codex, Antigravity, WorkBuddy, Pi, Copilot, DSH) via a deterministic Layer-1 ledger (`FactEvent`). Historically, each runtime required bespoke JSONL tailers, Hook scripts, or private SQLite probes.

As Coding Agents increasingly emit native **OpenTelemetry (`gen_ai.*`)** telemetry over OTLP (gRPC/HTTP JSON), future integrations **MUST** target the canonical `NormalizedAgentEvent` contract rather than introducing new fragile scrapers or private DB parsers.

## Contract Summary (`schemaVersion: "1.0"`)

`NormalizedAgentEvent` aligns with OpenTelemetry GenAI semantic conventions:

| Field | Type | Description |
| :--- | :--- | :--- |
| `schemaVersion` | `'1.0'` | Wire schema version for forward-compatible OTLP translation. |
| `eventName` | `NormalizedAgentEventName` | Canonical OTel event name (e.g. `gen_ai.session.start`, `gen_ai.user.prompt`, `gen_ai.tool.call`, `gen_ai.tool.result`, `gen_ai.turn.finish`). |
| `agentId` | `ManagedAgentSourceId \| string` | Originating agent identifier (e.g. `'codex'`, `'claude-code'`, `'antigravity'`). |
| `sessionId` | `string` | Agent-scoped session/thread identifier. |
| `timestampMs` | `number` | Unix epoch milliseconds (converted from OTel `timeUnixNano`). |
| `traceId` / `spanId` / `parentSpanId` | `string?` | Optional OTel trace context for multi-agent parent-child correlation. |
| `attributes` | `Record<string, string \| number \| boolean \| readonly string[]>` | GenAI attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.tool.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `vigil.cwd`, etc.). |

## Mapping to Layer-1 `FactEvent`

A future `OtelIngestionAdapter` implementing `EventIngestionPort` / `LiveIngestionPort` translates `NormalizedAgentEvent` directly into immutable Layer-1 `FactEvent` records:

| `NormalizedAgentEvent.eventName` | Layer-1 `FactEvent.kind` | Notes |
| :--- | :--- | :--- |
| `gen_ai.session.start` | `session_meta` (`SessionMetaFact`) | Maps `agentId`, `sessionId`, `attributes['vigil.cwd']`, and `parentSpanId` / `attributes['gen_ai.session.parent_id']` for subagent topology. |
| `gen_ai.user.prompt` | `user_prompt` (`UserPromptFact`) | Captures sanitized prompt text / intent anchor for episode segmentation. |
| `gen_ai.tool.call` | `action_started` (`ActionStartedFact`) | Uses `gen_ai.tool.name`, `gen_ai.tool.call.id`, and target path/command attributes classified by `domain/action-classifier`. |
| `gen_ai.tool.result` | `action_finished` (`ActionFinishedFact`) | Correlates via `gen_ai.tool.call.id`, capturing `ok`, duration, and normalized error fingerprint. |
| `gen_ai.turn.finish` | `assistant_note` / `lifecycle` | Projects `gen_ai.usage.*` token counts, `gen_ai.response.finish_reasons`, and settled state (`idle`). |

## Future OTLP Receiver Path

1. **OTLP Listener Adapter (`src/adapters/otel/`)**: Accept OTLP/HTTP JSON (`POST /v1/logs` and `POST /v1/traces`) on loopback only (`127.0.0.1`), bounded by payload size limits.
2. **Normalizer**: Convert OTLP LogRecords/Spans into `NormalizedAgentEvent` (`schemaVersion: '1.0'`).
3. **Fact Mapper**: Map `NormalizedAgentEvent` → `FactEvent[]` into `SessionEngine` without touching `src/domain/**`.
4. **Tiered Convergence**: When an agent exposes OTLP natively, mark it as Tier 1 authoritative and demote private SQLite/UI scraping for that agent.
