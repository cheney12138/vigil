<p align="center">
  <img src="assets/brand/vigil-logo-papercraft.png" width="160" alt="Vigil — Vigilant Owl on Emerald Heartbeat Pulse Branch" />
</p>

<h1 align="center">Vigil</h1>

<p align="center">
  <strong>Independent runtime control plane, delivery QA auditor, policy enforcer, and cross-session trap memory for Coding Agents</strong><br />
  macOS Dynamic Island Notch + Local Deterministic Daemon
</p>

Vigil (formerly prototyped as *AgentPulse × SmartFlow*) sits quietly in the MacBook notch as an independent 3rd-party flight recorder and control plane for Coding Agents such as **Antigravity**, **Pi**, **Claude Code**, **Codex**, and **WorkBuddy**.

## Core Capabilities (0-Token Deterministic Kernel)

- **3-Second Delivery QA Receipt** — Reconciles agent claims against real Git worktree truth (`git diff --numstat`), flags unverified mutations, cross-stack verification gaps, and failing exits.
- **4-Layer Slow / Hung Command Watchdog** — Combines 5-tier command SLO budgets (`T0` instant → `T4` daemon exempt), historical P95 baselines from SmartFlow `trace.db`, static runaway anti-pattern detection (broad unexcluded `grep -r`, `curl` without timeout, etc.), and on-demand OS `ps` process-tree probing.
- **Declarative Repo Policy & PreToolUse Gatekeeper** — `.agentpulse/rules.json` enforces command guards (`deny` / `confirm`), code architecture redlines, and build delivery contracts.
- **Multi-Agent File Conflict Radar** — Detects concurrent writes to the same source file across active parallel agents and generates one-click coordination prompts.
- **Cross-Session Deja-Vu Trap Memory** — Read-only `<2ms` lookup against local SmartFlow SQLite trace history to recall proven fixes when an agent hits a previously solved error.
- **Flight Recorder Blackbox Trace** — Dual-side rotating JSONL trace (`~/Library/Logs/AgentPulse/`) with unified timeline replay via `npm run replay -- trace`.

## Architecture

Strictly hexagonal 3-layer isolation:
- **Layer 1 (`FactEvent`)** — Immutable append-only event ledger.
- **Layer 2 (`src/domain/**`, `packages/policy/src/**`, `packages/smartflow-core/domain/**`)** — 100% deterministic, zero Node I/O, zero LLM dependencies (enforced by `npm run check:purity`).
- **Layer 3 (`SemanticAnnotation`)** — Optional on-demand / alerts-only LLM narrative overlay verified against Layer 1 facts.

## Quick Start

```bash
# Install & build TypeScript monorepo (daemon + policy + smartflow)
npm install
npm run build

# Check hexagonal purity & tests
npm run check:purity
npm test

# Build & test macOS Notch App (macOS 14+ / Swift 6)
swift test --package-path macos
./macos/scripts/build-app.sh release

# Inspect blackbox trace timeline
npm run replay -- trace --last 30m
```
