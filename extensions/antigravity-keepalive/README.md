# Vigil Keepalive Sidecar (Antigravity)

Minimal, zero-pollution Antigravity plugin that executes Vigil-approved KV-cache keepalive probes via the official `agentapi` CLI.

- **Zero MCP servers**
- **Zero hooks**
- **Zero rules**
- **Zero external npm dependencies** (pure Node ESM)

## How It Works

1. Writes an atomic liveness heartbeat to `~/.agentpulse/keepalive-sidecar-heartbeat.json` every 5 seconds.
2. Scans `~/.agentpulse/keepalive-queue/*.json` (oldest `createdAt` first, max 1 request per tick).
3. Enforces `~/.agentpulse/keepalive-policy.json` guards (enabled flag, sleep, screen lock, low-power mode, battery pause).
4. Drops expired requests (`now > deadlineMs`) and validates `conversationId` and the `[vigil-keepalive:` prompt prefix.
5. Invokes `agentapi send-message <conversationId> <prompt>` via `execFile` (no shell interpolation) and writes an atomic receipt to `~/.agentpulse/keepalive-receipts/<requestId>.json`.
6. Prunes receipts older than 1 hour.

## Install / Enable in Antigravity

Copy or symlink this directory into your Antigravity plugins directory, then enable **Vigil Keepalive Sidecar** in the Plugins Manager:

```bash
ln -s "$(pwd)/extensions/antigravity-keepalive" ~/.gemini/antigravity/plugins/vigil-keepalive
```

Override the state directory for local testing with `VIGIL_KEEPALIVE_DIR` or `--data-dir <path>`, and run a single tick with `--once`:

```bash
node extensions/antigravity-keepalive/sidecars/keepalive/keepalive-sidecar.mjs --data-dir /tmp/vigil-test --once
```
