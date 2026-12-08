import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, { normalizePlanSteps } from '../extensions/pi/agent-pulse-beacon.ts';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { parsePiSessionJsonl } from '../src/adapters/pi-jsonl/parser.js';
import { SqliteAssetWorkbenchAdapter } from '../src/adapters/smartflow/asset-workbench.js';
import {
  SourceRegistry,
  type WatchableIngestionPort,
} from '../src/app/daemon/source-registry.js';
import {
  HARNESS_PACK_END,
  HARNESS_PACK_START,
  VIGIL_MANAGED_END,
  buildHarnessPlaybookRuleLine,
  defaultClaudeStandaloneEfficiencyPath,
  defaultHarnessPackTargetPath,
  harnessPackDisplayPath,
  installHarnessPack,
  isHarnessPackInstalledSync,
  isHarnessPackSupported,
  readInstalledHarnessPlaybooksSync,
  setHarnessPlaybookEnabled,
} from '../src/app/harness-pack.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  BeaconEvent,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  PlanUpdatedFact,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const originalSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;

async function makeTempDir(prefix = 'vigil-pack-steps-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop-diagnoser';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `noop:${request.sessionId}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'offline',
      createdAt: Date.now(),
    };
  }
}

class MockTailer implements WatchableIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {
    this.onBatch = undefined;
  }

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  executionMode?: string;
  parameters: Record<symbol | string, unknown>;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: { steps: unknown[] } }>;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalSocketEnv === undefined) {
    delete process.env.AGENT_PULSE_SOCKET_PATH;
  } else {
    process.env.AGENT_PULSE_SOCKET_PATH = originalSocketEnv;
  }
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Pi agent-pulse-beacon update_steps tool', () => {
  it('registers TypeBox-compatible update_steps tool, emits plan_updated beacon, and suppresses tool_start/tool_end noise', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const receivedBeacons: BeaconEvent[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: (event) => receivedBeacons.push(event),
    });
    cleanups.push(() => server.stop());

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const registeredTools: RegisteredTool[] = [];
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
      registerTool: (tool: RegisteredTool) => {
        registeredTools.push(tool);
      },
    };
    agentPulseBeacon(pi);

    expect(registeredTools).toHaveLength(1);
    const tool = registeredTools[0]!;
    expect(tool.name).toBe('update_steps');
    expect(tool.executionMode).toBe('parallel');
    expect(tool.promptSnippet).toContain('3–8 step');
    expect(tool.promptGuidelines).toHaveLength(2);

    const typeBoxKind = Symbol.for('TypeBox.Kind');
    expect(tool.parameters[typeBoxKind]).toBe('Object');
    const props = tool.parameters['properties'] as Record<string, Record<symbol | string, unknown>>;
    const stepsSchema = props['steps']!;
    expect(stepsSchema[typeBoxKind]).toBe('Array');
    expect(stepsSchema['maxItems']).toBe(12);
    const itemSchema = stepsSchema['items'] as Record<symbol | string, unknown>;
    expect(itemSchema[typeBoxKind]).toBe('Object');
    const itemProps = itemSchema['properties'] as Record<string, Record<symbol | string, unknown>>;
    expect(itemProps['title']![typeBoxKind]).toBe('String');
    expect(itemProps['status']![typeBoxKind]).toBe('String');
    expect(itemProps['status']!['enum']).toEqual([
      'pending',
      'in_progress',
      'done',
      'skipped',
      'failed',
    ]);

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-steps-1',
        getSessionFile: () => '/tmp/pi-steps-1.jsonl',
        getCwd: () => '/work/demo',
      },
    };

    // Suppress tool_start / tool_end for update_steps, keep normal tools
    await handlers.get('tool_execution_start')?.({ toolName: 'update_steps', toolCallId: 'c1' }, ctx);
    await handlers.get('tool_execution_end')?.(
      { toolName: 'update_steps', toolCallId: 'c1', isError: false },
      ctx,
    );

    const longTitle = `A${'x'.repeat(150)}`;
    const result = await tool.execute(
      'c1',
      {
        steps: [
          { title: 'Inspect contracts', status: 'completed' },
          { title: longTitle, status: 'running' },
          { content: 'Run tests', status: 'pending' },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    expect(result.content[0]?.text).toBe('Updated checklist: 1/3 done');
    expect(result.details.steps).toHaveLength(3);
    expect(normalizePlanSteps(new Array(15).fill({ title: 'step', status: 'pending' }))).toHaveLength(
      12,
    );

    await handlers.get('tool_execution_start')?.(
      { toolName: 'read', toolCallId: 'c2', args: { path: 'src/a.ts' } },
      ctx,
    );

    await waitFor(() => receivedBeacons.length === 2, 'plan_updated and read tool_start');
    expect(receivedBeacons.map((b) => b.kind)).toEqual(['plan_updated', 'tool_start']);
    expect(receivedBeacons[0]?.planSteps).toEqual([
      { title: 'Inspect contracts', status: 'done' },
      { title: `${'A' + 'x'.repeat(118)}…`, status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
    ]);
  });
});

describe('parsePiSessionJsonl plan_updated parsing', () => {
  it('converts update_steps toolCall + toolResult into PlanUpdatedFact without inflating totalActions', () => {
    const jsonl = [
      JSON.stringify({
        type: 'session',
        id: 'pi-plan-sess',
        cwd: '/work/demo',
        timestamp: '2026-12-03T10:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-03T10:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Implement feature X' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-03T10:00:02.000Z',
        message: {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            {
              type: 'toolCall',
              id: 'call-plan-1',
              name: 'update_steps',
              arguments: {
                steps: [
                  { title: 'Read files', status: 'in_progress' },
                  { title: 'Edit parser', status: 'pending' },
                  { title: 'Run vitest', status: 'pending' },
                ],
              },
            },
            {
              type: 'toolCall',
              id: 'call-read-1',
              name: 'read',
              arguments: { path: 'src/app/cli.ts' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e3',
        parentId: 'e2',
        timestamp: '2026-12-03T10:00:03.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call-plan-1',
          toolName: 'update_steps',
          isError: false,
          content: [{ type: 'text', text: 'Updated checklist: 0/3 done' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e4',
        parentId: 'e3',
        timestamp: '2026-12-03T10:00:04.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call-read-1',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'file content' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e5',
        parentId: 'e4',
        timestamp: '2026-12-03T10:00:05.000Z',
        message: {
          role: 'assistant',
          stopReason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'call-plan-2',
              name: 'update_plan',
              input: {
                plan: [
                  { step: 'Read files', status: 'completed' },
                  { step: 'Edit parser', status: 'running' },
                  { step: 'Run vitest', status: 'pending' },
                ],
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e6',
        parentId: 'e5',
        timestamp: '2026-12-03T10:00:06.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call-plan-2',
          isError: true,
          content: [{ type: 'text', text: 'ignored silent error' }],
        },
      }),
    ].join('\n');

    const ingested = parsePiSessionJsonl(jsonl, '/tmp/pi-plan-sess.jsonl');
    const planFacts = ingested.events.filter(
      (event): event is PlanUpdatedFact => event.kind === 'plan_updated',
    );
    expect(planFacts).toHaveLength(2);
    expect(planFacts[0]?.steps).toEqual([
      { title: 'Read files', status: 'in_progress' },
      { title: 'Edit parser', status: 'pending' },
      { title: 'Run vitest', status: 'pending' },
    ]);
    expect(planFacts[1]?.steps).toEqual([
      { title: 'Read files', status: 'done' },
      { title: 'Edit parser', status: 'in_progress' },
      { title: 'Run vitest', status: 'pending' },
    ]);

    // update_steps / update_plan must not emit ActionStarted / ActionFinished facts
    const actionStarts = ingested.events.filter((e) => e.kind === 'action_started');
    const actionFinishes = ingested.events.filter((e) => e.kind === 'action_finished');
    expect(actionStarts).toHaveLength(1);
    expect(actionStarts[0]?.kind === 'action_started' ? actionStarts[0].tool : '').toBe('read');
    expect(actionFinishes).toHaveLength(1);

    const engine = new SessionEngine();
    engine.appendAll(ingested.events);
    const projection = engine.getProjection();
    expect(projection.summary.totalActions).toBe(1);
    expect(projection.turns[0]?.planSteps).toEqual(planFacts[1]?.steps);
  });
});

describe('Harness Efficacy Pack (reversible per-agent instruction packs)', () => {
  it('installs idempotently and uninstalls cleanly without altering user rules across all 5 agents (including @import and dsh)', async () => {
    const home = await makeTempDir('vigil-hpack-');

    const cases: Array<{
      sourceId: 'claude-code' | 'codex' | 'workbuddy' | 'pi' | 'dsh';
      expectedRelPath: string;
      expectedDisplayPath: string;
      expectedTokens: string[];
      usesImport?: boolean;
    }> = [
      {
        sourceId: 'antigravity',
        expectedRelPath: path.join('.gemini', 'config', 'AGENTS.md'),
        expectedDisplayPath: '~/.gemini/config/AGENTS.md',
        expectedTokens: ['`update_steps`', '`invoke_subagent`'],
      },
      {
        sourceId: 'claude-code',
        expectedRelPath: path.join('.claude', 'CLAUDE.md'),
        expectedDisplayPath: '~/.claude/CLAUDE.md',
        expectedTokens: ['`TaskCreate`', '`TaskUpdate`', '`TodoWrite`', '`Agent`'],
        usesImport: true,
      },
      {
        sourceId: 'codex',
        expectedRelPath: path.join('.codex', 'AGENTS.md'),
        expectedDisplayPath: '~/.codex/AGENTS.md',
        expectedTokens: ['`update_plan`', '`spawn_agent`'],
      },
      {
        sourceId: 'workbuddy',
        expectedRelPath: path.join('.workbuddy', 'AGENTS.md'),
        expectedDisplayPath: '~/.workbuddy/AGENTS.md',
        expectedTokens: ['`TaskCreate`', '`TaskUpdate`', '`TodoWrite`', '`Agent`'],
      },
      {
        sourceId: 'pi',
        expectedRelPath: path.join('.pi', 'agent', 'AGENTS.md'),
        expectedDisplayPath: '~/.pi/agent/AGENTS.md',
        expectedTokens: ['`update_steps`', '`subagent`'],
      },
      {
        sourceId: 'dsh',
        expectedRelPath: path.join('.dsh', 'AGENTS.md'),
        expectedDisplayPath: '~/.dsh/AGENTS.md',
        expectedTokens: ['精简清单', '并行子任务'],
      },
    ];

    for (const item of cases) {
      expect(isHarnessPackSupported(item.sourceId)).toBe(true);
      expect(harnessPackDisplayPath(item.sourceId)).toBe(item.expectedDisplayPath);
      const targetPath = defaultHarnessPackTargetPath(item.sourceId, { homeDir: home });
      expect(targetPath).toBe(path.join(home, item.expectedRelPath));

      const userPrelude = '# My Custom Rules\n\n- Keep things simple.\n';
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, userPrelude, 'utf8');

      // Install
      const firstInstall = await installHarnessPack({ sourceId: item.sourceId, homeDir: home });
      expect(firstInstall.installed).toBe(true);
      expect(firstInstall.changed).toBe(true);
      expect(isHarnessPackInstalledSync(targetPath)).toBe(true);

      const contentAfterInstall = await readFile(targetPath, 'utf8');
      expect(contentAfterInstall).toContain(userPrelude.trim());
      expect(contentAfterInstall).toContain('<!-- vigil-managed:start v=2');
      expect(contentAfterInstall).toContain(VIGIL_MANAGED_END);

      if (item.usesImport === true) {
        expect(contentAfterInstall).toContain('mode=import');
        expect(contentAfterInstall).toContain('@~/.vigil/agents/claude-code.md');
        const standalonePath = defaultClaudeStandaloneEfficiencyPath({ homeDir: home });
        expect(existsSync(standalonePath)).toBe(true);
        const standaloneContent = await readFile(standalonePath, 'utf8');
        expect(standaloneContent).toContain('managed_by: vigil');
        for (const token of item.expectedTokens) {
          expect(standaloneContent).toContain(token);
        }
        expect(standaloneContent).toContain(
          buildHarnessPlaybookRuleLine(item.sourceId, 'targeted-verify-first'),
        );
      } else {
        for (const token of item.expectedTokens) {
          expect(contentAfterInstall).toContain(token);
        }
        expect(contentAfterInstall).toContain(
          buildHarnessPlaybookRuleLine(item.sourceId, 'targeted-verify-first'),
        );
      }

      // Idempotent second install
      const secondInstall = await installHarnessPack({ sourceId: item.sourceId, homeDir: home });
      expect(secondInstall.installed).toBe(true);
      expect(secondInstall.changed).toBe(false);
      expect(await readFile(targetPath, 'utf8')).toBe(contentAfterInstall);

      // Uninstall restores exact user rules & removes standalone file
      const firstUninstall = await installHarnessPack({
        sourceId: item.sourceId,
        homeDir: home,
        uninstall: true,
      });
      expect(firstUninstall.installed).toBe(false);
      expect(firstUninstall.changed).toBe(true);
      expect(isHarnessPackInstalledSync(targetPath)).toBe(false);
      expect(await readFile(targetPath, 'utf8')).toBe(userPrelude);
      if (item.usesImport === true) {
        expect(existsSync(defaultClaudeStandaloneEfficiencyPath({ homeDir: home }))).toBe(false);
      }

      // Idempotent second uninstall
      const secondUninstall = await installHarnessPack({
        sourceId: item.sourceId,
        homeDir: home,
        uninstall: true,
      });
      expect(secondUninstall.installed).toBe(false);
      expect(secondUninstall.changed).toBe(false);
    }

    // Install into non-existent regular file and uninstall -> removes 0-byte empty file cleanly
    const freshTarget = path.join(home, 'fresh', 'AGENTS.md');
    await installHarnessPack({ sourceId: 'pi', targetPath: freshTarget });
    expect(isHarnessPackInstalledSync(freshTarget)).toBe(true);
    await installHarnessPack({ sourceId: 'pi', targetPath: freshTarget, uninstall: true });
    expect(isHarnessPackInstalledSync(freshTarget)).toBe(false);
    expect(existsSync(freshTarget)).toBe(false);
  });

  it('preserves symlinks on install/uninstall without destroying dotfiles link, and migrates legacy fences', async () => {
    const home = await makeTempDir('vigil-hpack-sym-');
    const dotfilesDir = path.join(home, 'dotfiles');
    const realFile = path.join(dotfilesDir, 'codex-AGENTS.md');
    const linkFile = path.join(home, '.codex', 'AGENTS.md');

    await mkdir(dotfilesDir, { recursive: true });
    await mkdir(path.dirname(linkFile), { recursive: true });
    await writeFile(realFile, '', 'utf8');
    await symlink(realFile, linkFile);

    await installHarnessPack({ sourceId: 'codex', homeDir: home });
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    expect(await readFile(realFile, 'utf8')).toContain('<!-- vigil-managed:start v=2');

    // Uninstall down to empty must keep symlink intact instead of unlinking it
    await installHarnessPack({ sourceId: 'codex', homeDir: home, uninstall: true });
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    expect(await readFile(realFile, 'utf8')).toBe('');

    // Legacy v1 fence migration in-place -> upgrades to vigil-managed v2
    const legacyTarget = path.join(home, 'legacy', 'AGENTS.md');
    await mkdir(path.dirname(legacyTarget), { recursive: true });
    await writeFile(
      legacyTarget,
      [
        '# User Intro',
        '',
        HARNESS_PACK_START,
        '## Vigil 工程效率约定（可逆内置包）',
        '- old verbose rule',
        HARNESS_PACK_END,
        '',
      ].join('\n'),
      'utf8',
    );
    expect(isHarnessPackInstalledSync(legacyTarget)).toBe(true);
    expect(readInstalledHarnessPlaybooksSync(legacyTarget)).toHaveLength(4);

    await setHarnessPlaybookEnabled({
      sourceId: 'dsh',
      playbookId: 'small-task-fast-path',
      enabled: false,
      targetPath: legacyTarget,
    });
    const migrated = await readFile(legacyTarget, 'utf8');
    expect(migrated).not.toContain(HARNESS_PACK_START);
    expect(migrated).not.toContain(HARNESS_PACK_END);
    expect(migrated).toContain('# User Intro');
    expect(migrated).toContain(
      '<!-- vigil-managed:start v=2 playbooks=checklist-anchoring,disjoint-parallel-subagents,targeted-verify-first -->',
    );
  });

  it('toggles targeted-verify-first on and off reversibly without disturbing user rules', async () => {
    const home = await makeTempDir('vigil-hpack-verify-');
    const targetPath = defaultHarnessPackTargetPath('codex', { homeDir: home });
    const userPrelude = '# User Global Rules\n\n- Keep PR diffs focused.\n';
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, userPrelude, 'utf8');

    const verifyRule = buildHarnessPlaybookRuleLine('codex', 'targeted-verify-first');
    expect(verifyRule).toContain('校验前移');

    // Enable targeted-verify-first alone -> v2 fence with single playbook
    const enabledRes = await setHarnessPlaybookEnabled({
      sourceId: 'codex',
      playbookId: 'targeted-verify-first',
      enabled: true,
      targetPath,
    });
    expect(enabledRes.installed).toBe(true);
    expect(enabledRes.changed).toBe(true);
    expect(enabledRes.packVersion).toBe('v2:targeted-verify-first');
    expect(enabledRes.enabledPlaybooks).toEqual(['targeted-verify-first']);
    expect(readInstalledHarnessPlaybooksSync(targetPath)).toEqual(['targeted-verify-first']);

    const afterEnable = await readFile(targetPath, 'utf8');
    expect(afterEnable).toContain('<!-- vigil-managed:start v=2 playbooks=targeted-verify-first -->');
    expect(afterEnable).toContain(verifyRule);
    expect(afterEnable).toContain(userPrelude.trim());

    // Idempotent second enable
    const secondEnable = await setHarnessPlaybookEnabled({
      sourceId: 'codex',
      playbookId: 'targeted-verify-first',
      enabled: true,
      targetPath,
    });
    expect(secondEnable.changed).toBe(false);

    // Disable targeted-verify-first -> cleanly removes fence and restores exact user rules
    const disabledRes = await setHarnessPlaybookEnabled({
      sourceId: 'codex',
      playbookId: 'targeted-verify-first',
      enabled: false,
      targetPath,
    });
    expect(disabledRes.installed).toBe(false);
    expect(disabledRes.changed).toBe(true);
    expect(disabledRes.enabledPlaybooks).toEqual([]);
    expect(isHarnessPackInstalledSync(targetPath)).toBe(false);
    expect(await readFile(targetPath, 'utf8')).toBe(userPrelude);
  });
});

describe('SourceRegistry + LiveDaemon + AssetWorkbench integration', () => {
  it('completes source_control install/uninstall_harness_pack and plan_updated beacon live roundtrip', async () => {
    const home = await makeTempDir('vigil-live-pack-');
    const stateDir = path.join(home, '.agentpulse');
    const socketPath = path.join(home, 'pulse.sock');
    const piTailer = new MockTailer();
    const piBeaconTargetPath = path.join(
      home,
      '.pi',
      'agent',
      'extensions',
      'agent-pulse-beacon.ts',
    );

    let daemon!: LiveDaemon;
    const registry = new SourceRegistry({
      tailers: {
        pi: piTailer,
        antigravity: new MockTailer(),
        'claude-code': new MockTailer(),
        codex: new MockTailer(),
        workbuddy: new MockTailer(),
      },
      homeDir: home,
      stateDir,
      piDir: path.join(home, '.pi'),
      antigravityRoot: path.join(home, '.gemini', 'antigravity'),
      claudeRoot: path.join(home, '.claude'),
      codexRoot: path.join(home, '.codex'),
      workBuddyRoot: path.join(home, '.workbuddy'),
      piBeaconTargetPath,
      agyHooksJsonPath: path.join(home, '.gemini', 'config', 'hooks.json'),
      claudeSettingsPath: path.join(home, '.claude', 'settings.json'),
      codexHooksPath: path.join(home, '.codex', 'hooks.json'),
      workBuddySettingsPath: path.join(home, '.workbuddy', 'settings.json'),
      cliDistPath: '/opt/cli.js',
      onSourceDisabled: (sourceId) => daemon.removeSessionsByAgentType(sourceId),
    });

    const server = new UnixSocketServer({ socketPath });
    daemon = new LiveDaemon({
      ingestion: registry,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      getAgentSources: () => registry.getStatuses(daemon.getActiveCountsBySource()),
      onSourceControl: (control) => registry.applyControl(control),
      isSourceMonitoringEnabled: (sourceId) => registry.isMonitoringEnabled(sourceId),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    await client.connect();
    cleanups.push(() => client.close());

    const snapshot = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'initial snapshot',
    );

    const agyInit = snapshot.agentSources?.find((s) => s.id === 'antigravity');
    const piInit = snapshot.agentSources?.find((s) => s.id === 'pi');
    expect(agyInit?.harnessPackSupported).toBe(true);
    expect(agyInit?.harnessPackInstalled).toBe(false);
    expect(agyInit?.harnessPackPath).toBe('~/.gemini/config/AGENTS.md');
    expect(piInit?.harnessPackSupported).toBe(true);
    expect(piInit?.harnessPackInstalled).toBe(false);
    expect(piInit?.harnessPackPath).toBe('~/.pi/agent/AGENTS.md');

    // Install Pi harness pack via IPC source_control (should also auto-install Pi beacon)
    client.send({
      type: 'source_control',
      control: { sourceId: 'pi', op: 'install_harness_pack' },
    });

    const installUpdate = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'agent_sources_update' }> =>
            m.type === 'agent_sources_update' &&
            m.lastResult?.sourceId === 'pi' &&
            m.lastResult?.op === 'install_harness_pack',
        ),
      'pi install_harness_pack update',
    );
    expect(installUpdate.lastResult?.ok).toBe(true);
    expect(installUpdate.lastResult?.message).toContain('update_steps');
    expect(existsSync(piBeaconTargetPath)).toBe(true);
    const piAfterInstall = installUpdate.agentSources.find((s) => s.id === 'pi');
    expect(piAfterInstall?.harnessPackInstalled).toBe(true);
    expect(piAfterInstall?.hookInstalled).toBe(true);

    // Uninstall Pi harness pack via IPC
    client.send({
      type: 'source_control',
      control: { sourceId: 'pi', op: 'uninstall_harness_pack' },
    });
    const uninstallUpdate = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'agent_sources_update' }> =>
            m.type === 'agent_sources_update' &&
            m.lastResult?.sourceId === 'pi' &&
            m.lastResult?.op === 'uninstall_harness_pack',
        ),
      'pi uninstall_harness_pack update',
    );
    expect(uninstallUpdate.lastResult?.ok).toBe(true);
    expect(uninstallUpdate.agentSources.find((s) => s.id === 'pi')?.harnessPackInstalled).toBe(
      false,
    );

    // Antigravity harness pack install/uninstall roundtrip preserves user text in ~/.gemini/config/AGENTS.md
    const agyAgentsPath = path.join(home, '.gemini', 'config', 'AGENTS.md');
    const agyUserPrelude = '# Antigravity User Rules\n\n- Keep workspace clean.\n';
    await mkdir(path.dirname(agyAgentsPath), { recursive: true });
    await writeFile(agyAgentsPath, agyUserPrelude, 'utf8');

    client.send({
      type: 'source_control',
      control: { sourceId: 'antigravity', op: 'install_harness_pack' },
    });
    const agyInstallRes = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'agent_sources_update' }> =>
            m.type === 'agent_sources_update' &&
            m.lastResult?.sourceId === 'antigravity' &&
            m.lastResult?.op === 'install_harness_pack',
        ),
      'antigravity install_harness_pack',
    );
    expect(agyInstallRes.lastResult?.ok).toBe(true);
    expect(agyInstallRes.agentSources.find((s) => s.id === 'antigravity')?.harnessPackInstalled).toBe(
      true,
    );
    const agyContentAfterInstall = await readFile(agyAgentsPath, 'utf8');
    expect(agyContentAfterInstall).toContain(agyUserPrelude.trim());
    expect(agyContentAfterInstall).toContain('<!-- vigil-managed:start v=2');
    expect(agyContentAfterInstall).toContain('`update_steps`');
    expect(agyContentAfterInstall).toContain('`invoke_subagent`');
    expect(agyContentAfterInstall).toContain(VIGIL_MANAGED_END);

    client.send({
      type: 'source_control',
      control: { sourceId: 'antigravity', op: 'uninstall_harness_pack' },
    });
    const agyUninstallRes = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'agent_sources_update' }> =>
            m.type === 'agent_sources_update' &&
            m.lastResult?.sourceId === 'antigravity' &&
            m.lastResult?.op === 'uninstall_harness_pack',
        ),
      'antigravity uninstall_harness_pack',
    );
    expect(agyUninstallRes.lastResult?.ok).toBe(true);
    expect(agyUninstallRes.agentSources.find((s) => s.id === 'antigravity')?.harnessPackInstalled).toBe(
      false,
    );
    expect(await readFile(agyAgentsPath, 'utf8')).toBe(agyUserPrelude);

    // Live plan_updated beacon roundtrip: seed user prompt turn, then send plan_updated beacon
    const sessionId = 'pi-live-plan-1';
    const baseTs = Date.now();
    piTailer.emit({
      sessionId,
      agentType: 'pi',
      cwd: '/work/demo',
      sourcePath: path.join(home, 'pi-live-plan-1.jsonl'),
      reset: true,
      events: [
        {
          kind: 'session_meta',
          id: `${sessionId}:meta`,
          parentId: null,
          ts: baseTs,
          sessionId,
          cwd: '/work/demo',
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: `${sessionId}:prompt`,
          parentId: `${sessionId}:meta`,
          ts: baseTs + 10,
          text: 'Wire update_steps into live daemon',
        },
      ],
    });

    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    const beaconHandlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
    const tools: RegisteredTool[] = [];
    agentPulseBeacon({
      on: (name: string, fn: (ev: unknown, ctx: unknown) => unknown) =>
        beaconHandlers.set(name, fn),
      registerTool: (tool: RegisteredTool) => tools.push(tool),
    });

    await tools[0]!.execute(
      'call-steps-1',
      {
        steps: [
          { title: 'Add beacon handler', status: 'done' },
          { title: 'Broadcast snapshot', status: 'in_progress' },
          { title: 'Verify in notch', status: 'pending' },
        ],
      },
      undefined,
      undefined,
      {
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => path.join(home, 'pi-live-plan-1.jsonl'),
          getCwd: () => '/work/demo',
        },
      },
    );

    const planBroadcast = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'session_update' }> =>
            m.type === 'session_update' &&
            m.session.sessionId === sessionId &&
            (m.session.projection.turns[0]?.planSteps?.length ?? 0) === 3,
        ),
      'session_update with planSteps',
    );

    expect(planBroadcast.session.projection.turns[0]?.planSteps).toEqual([
      { title: 'Add beacon handler', status: 'done' },
      { title: 'Broadcast snapshot', status: 'in_progress' },
      { title: 'Verify in notch', status: 'pending' },
    ]);
  });

  it('AssetWorkbench covers ~/.workbuddy/AGENTS.md in global corpus and routes global export to ~/.vigil/handbook instead of ~/.workbuddy/AGENTS.md', async () => {
    const home = await makeTempDir('vigil-wb-wb-');
    const smartflowDir = path.join(home, '.smartflow');
    const repoDir = path.join(home, 'repo-demo');
    await mkdir(smartflowDir, { recursive: true });
    await mkdir(path.join(home, '.workbuddy'), { recursive: true });
    await mkdir(repoDir, { recursive: true });

    await writeFile(
      path.join(smartflowDir, 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const wbAgentsPath = path.join(home, '.workbuddy', 'AGENTS.md');
    await writeFile(wbAgentsPath, '- 严禁在测试中使用真实用户目录\n', 'utf8');

    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT,
        project_key TEXT,
        cwd TEXT,
        started_at INTEGER,
        last_active_at INTEGER
      );
      CREATE TABLE interaction_verdicts (
        episode_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_key TEXT,
        user_turn_id TEXT NOT NULL,
        prompt_version TEXT,
        model_id TEXT,
        tier TEXT,
        feature_key TEXT,
        category TEXT,
        scope TEXT,
        canonical_topic TEXT NOT NULL,
        human_summary TEXT NOT NULL,
        export_target TEXT,
        draft_content TEXT,
        confidence REAL,
        evidence_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'workbuddy', 'repo-demo', repoDir, now - 10_000, now);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s2', 'pi', 'repo-demo', repoDir, now - 5_000, now);

    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1) Already covered by ~/.workbuddy/AGENTS.md -> should be deduplicated
    insertVerdict.run(
      'ep-wb-covered',
      's1',
      null,
      't1',
      'global_stage',
      'boundary',
      'global',
      '禁止在测试中使用真实用户目录',
      '严禁在测试中使用真实用户目录',
      'GLOBAL_AGENTS_MD',
      '严禁在测试中使用真实用户目录',
      0.93,
      JSON.stringify({
        episodeId: 'ep-wb-covered',
        sessionId: 's1',
        timestamp: now - 3000,
        userText: '严禁在测试中使用真实用户目录',
      }),
      now - 3000,
    );

    // 2) Uncovered project rule -> should expose global:workbuddy option
    insertVerdict.run(
      'ep-wb-proj-1',
      's1',
      'repo-demo',
      't2',
      'repo_rule',
      'boundary',
      'project',
      '修改后必须跑类型检查',
      '改动完成后执行 npm run typecheck 验证',
      'REPO_AGENTS_MD',
      '改动完成后执行 npm run typecheck 验证',
      0.91,
      JSON.stringify({
        episodeId: 'ep-wb-proj-1',
        sessionId: 's1',
        timestamp: now - 2000,
        userText: '先跑 npm run typecheck',
      }),
      now - 2000,
    );
    insertVerdict.run(
      'ep-wb-proj-2',
      's2',
      'repo-demo',
      't3',
      'repo_rule',
      'boundary',
      'project',
      '修改后必须跑类型检查',
      '改动完成后执行 npm run typecheck 验证',
      'REPO_AGENTS_MD',
      '改动完成后执行 npm run typecheck 验证',
      0.92,
      JSON.stringify({
        episodeId: 'ep-wb-proj-2',
        sessionId: 's2',
        timestamp: now - 1000,
        userText: '必须执行 npm run typecheck',
      }),
      now - 1000,
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
    });
    const candidates = workbench.listCandidates();
    expect(candidates.some((c) => c.title.includes('真实用户目录'))).toBe(false);
    expect(candidates.length).toBeGreaterThan(0);
    const first = candidates[0]!;
    // Global dirty-write target `global:workbuddy` is retired; project rules converge to vigil/repo targets
    expect(first.targetOptions?.some((opt) => opt.id === 'global:workbuddy')).toBe(false);
    expect(first.targetOptions?.some((opt) => opt.id === 'vigil:handbook:project')).toBe(true);
  });
});
