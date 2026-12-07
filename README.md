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

## Supported Coding Agents

| Agent | Integration Mode | Capabilities |
| :--- | :--- | :--- |
| **Claude Code** | Native Hook (`PreToolUse` / `PostToolUse` / `Stop`) | Live timeline, policy enforcement, slow watchdog, QA receipt |
| **Codex (CLI & Desktop)** | Native Hook / Session Watcher | Real-time command & file-diff telemetry, QA receipt |
| **Pi** | Native Extension (`extensions/pi/agent-pulse-beacon.ts`) | Live tool/turn beacon, policy guard, conflict radar |
| **GitHub Copilot** | Native Hook | Tool lifecycle tracking, policy guard, QA receipt |
| **WorkBuddy** | Native Hook | Tool lifecycle tracking, policy guard, QA receipt |
| **DSH** | Native Hook | Tool lifecycle tracking, policy guard, QA receipt |
| **Antigravity** | Local Trace + Native Host Jump | Session monitoring, approval surface, host-window jump (optional macOS Accessibility permission) |

## Beta Install (`0.1.0` macOS 14+)

Vigil `0.1.0` beta bundles the standalone Node daemon directly inside `Vigil.app` (`Contents/Resources/daemon/`).

1. **Prerequisite**: Install `Node.js >= 22.5` (required for built-in `node:sqlite` with zero native C++ build dependencies; supports Homebrew, `nvm`, `fnm`, `mise`, `volta`, and `asdf`).
2. **Download**: Grab `Vigil-0.1.0.dmg` from [GitHub Releases](https://github.com/cheney12138/vigil/releases) and drag `Vigil.app` into `/Applications`.
3. **First Launch (Unsigned / Dev-Signed Beta)**: If macOS Gatekeeper blocks the first launch, clear the quarantine attribute:
   ```bash
   xattr -dr com.apple.quarantine /Applications/Vigil.app
   ```
   On first launch, Vigil automatically starts its bundled daemon and runs an initial background scan of your local agent sessions to build `~/.smartflow/trace.db` for experience rules and analytics. Future updates can be installed in-app via Sparkle (**检查更新…**).
4. **Feedback & Issues**: Report bugs or feature requests at [github.com/cheney12138/vigil/issues](https://github.com/cheney12138/vigil/issues).

## Developer Quick Start

```bash
# Install & build TypeScript monorepo (daemon + policy + smartflow)
npm install
npm run build

# Check hexagonal purity & tests
npm run check:purity
npm test

# Build, stage bundled daemon & run local Vigil.app (macOS 14+ / XcodeGen + mcak)
cd macos && mcak dev

# Run Swift unit tests
swift test --package-path macos

# Inspect blackbox trace timeline
npm run replay -- trace --last 30m
```
