import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FsLocalHookRegistry } from '../src/adapters/local-hooks/fs-local-hook-registry.js';
import {
  buildLocalHooksSnapshot,
  classifyLocalHookConflicts,
  type LocalHookItem,
} from '../src/domain/local-hooks.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-local-hooks-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeText(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('FsLocalHookRegistry', () => {
  it('scans all 7 coding agents, aggregates multi-event scripts, supports JSONC, and fails open on corrupt JSON', async () => {
    const home = createTempHome();

    // 1. Antigravity user config (JSONC with comments & trailing commas)
    writeText(
      join(home, '.gemini', 'config', 'hooks.json'),
      `{
        // Vigil own hook
        "agent-pulse": {
          "PreToolUse": [
            {
              "matcher": "*",
              "hooks": [{ "type": "command", "command": "node /opt/vigil/dist/app/cli.js hook agy" }]
            }
          ],
        },
        "context-compact-reminder": {
          "PreInvocation": [
            { "type": "command", "command": "bash ~/.gemini/scripts/context-compact-reminder.sh" }
          ],
          "Stop": [
            { "type": "command", "command": "bash ~/.gemini/scripts/context-compact-reminder.sh --stop" }
          ]
        }
      }`,
    );

    // 2. Antigravity plugin hook
    writeJson(join(home, '.gemini', 'config', 'plugins', 'billion-context', 'hooks.json'), {
      'billion-context-acp': {
        PreInvocation: [{ type: 'command', command: 'node /opt/billion-context/hook.js' }],
        PreCompact: [{ type: 'command', command: 'node /opt/billion-context/hook.js --compact' }],
      },
    });

    // 3. Claude Code settings.json: same script across 4 events + Vigil + unrelated keys
    writeJson(join(home, '.claude', 'settings.json'), {
      env: { ANTHROPIC_MODEL: 'claude-sonnet-4-6' },
      permissions: { allow: ['Read'] },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|Edit',
            hooks: [
              { type: 'command', command: 'node "/opt/vigil/dist/app/cli.js" hook claude --event PreToolUse' },
              { type: 'command', command: 'node "~/.claude/hooks/gitnexus-hook.cjs" --event PreToolUse', timeout: 5 },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: 'Edit',
            hooks: [
              { type: 'command', command: 'node "~/.claude/hooks/gitnexus-hook.cjs" --event PostToolUse' },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              { type: 'command', command: 'node "~/.claude/hooks/gitnexus-hook.cjs" --event Stop' },
              { type: 'command', command: 'node "/opt/vigil/dist/app/cli.js" hook claude --event Stop' },
            ],
          },
        ],
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: 'node "~/.claude/hooks/gitnexus-hook.cjs" --event SessionStart' },
            ],
          },
        ],
      },
    });

    // Claude plugin hook (within depth 3) + corrupt JSON fail-open test
    writeJson(join(home, '.claude', 'plugins', 'pilot-ext', 'hooks', 'hooks.json'), {
      hooks: {
        PostToolUse: [
          {
            hooks: [{ type: 'command', command: 'bash ~/.claude/plugins/pilot-ext/claude-code-loongsuite-pilot-hook.sh' }],
          },
        ],
      },
    });
    writeText(join(home, '.claude', 'plugins', 'broken', 'hooks.json'), '{ invalid json');

    // 4. Codex hooks.json (top-level event map)
    writeJson(join(home, '.codex', 'hooks.json'), {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: '~/.codex/hooks/herdr-agent-state.sh pre' }],
        },
      ],
      Stop: [
        {
          hooks: [{ type: 'command', command: '~/.codex/hooks/herdr-agent-state.sh stop' }],
        },
      ],
    });

    // 5. WorkBuddy settings.json
    writeJson(join(home, '.workbuddy', 'settings.json'), {
      theme: 'dark',
      hooks: {
        PostToolUse: [{ hooks: [{ type: 'command', command: 'bash ~/.workbuddy/audit.sh' }] }],
      },
    });

    // 6. DSH hooks.json (nested hooks map)
    writeJson(join(home, '.dsh', 'hooks.json'), {
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'python3 ~/.dsh/guard.py' }] }],
      },
    });

    // 7. Copilot hooks/*.json
    writeJson(join(home, '.copilot', 'hooks', 'vigil.json'), {
      hooks: {
        preToolUse: [{ type: 'bash', bash: 'node /opt/vigil/dist/app/cli.js copilot-hook --event preToolUse' }],
      },
    });
    writeJson(join(home, '.copilot', 'hooks', 'security-scan.json'), {
      hooks: {
        preToolUse: [{ type: 'bash', bash: '~/.copilot/scripts/security-scan.sh', timeoutSec: 10 }],
      },
    });

    // 8. Pi extensions (file + directory + Vigil beacon + hidden file ignored)
    writeText(join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts'), 'export default {};\n');
    writeText(join(home, '.pi', 'agent', 'extensions', 'context-guard.ts'), 'export default {};\n');
    writeText(join(home, '.pi', 'agent', 'extensions', 'my-dir-ext', 'index.ts'), 'export default {};\n');
    writeText(join(home, '.pi', 'agent', 'extensions', '.DS_Store'), 'ignored');

    const registry = new FsLocalHookRegistry({ homeDir: home });
    const snapshot = await registry.inspectSnapshot({ nowMs: 1_700_000_000_000 });

    expect(snapshot.scannedAt).toBe(1_700_000_000_000);
    // Items expected:
    // Antigravity: agent-pulse (vigil), context-compact-reminder, billion-context-acp
    // Claude: Vigil (agent-pulse), gitnexus-hook.cjs, claude-code-loongsuite-pilot-hook.sh
    // Codex: herdr-agent-state.sh
    // WorkBuddy: audit.sh
    // DSH: guard.py
    // Copilot: vigil.json, security-scan.json
    // Pi: agent-pulse-beacon.ts, context-guard.ts, my-dir-ext
    expect(snapshot.summary.totalCount).toBe(14);
    expect(snapshot.summary.vigilCount).toBe(4);
    expect(snapshot.summary.externalCount).toBe(10);
    expect(snapshot.summary.mutedCount).toBe(0);

    // Check Antigravity plugin metadata
    const billion = snapshot.items.find((i) => i.name === 'billion-context-acp');
    expect(billion).toBeDefined();
    expect(billion!.originKind).toBe('plugin');
    expect(billion!.pluginName).toBe('billion-context');
    expect(billion!.note).toBe('来自 Antigravity 插件，插件升级时可能重新写入');
    expect(billion!.riskLevel).toBe('warn');
    expect(billion!.conflicts.some((c) => c.code === 'compact_overlap')).toBe(true);

    // Check Antigravity context-compact-reminder conflicts (non-explicit Stop -> warn + compact_overlap)
    const compactReminder = snapshot.items.find((i) => i.name === 'context-compact-reminder');
    expect(compactReminder).toBeDefined();
    expect(compactReminder!.riskLevel).toBe('warn');
    expect(compactReminder!.conflicts.map((c) => c.code)).toEqual(
      expect.arrayContaining(['blocking_stop', 'compact_overlap']),
    );
    expect(compactReminder!.conflicts.find((c) => c.code === 'blocking_stop')?.label).toBe('挂载结束钩子');

    // Check Claude gitnexus-hook.cjs aggregation across 4 events into 1 item
    const gitnexus = snapshot.items.find(
      (i) => i.agentType === 'claude-code' && i.name === 'gitnexus-hook.cjs',
    );
    expect(gitnexus).toBeDefined();
    expect(gitnexus!.entryCount).toBe(4);
    expect(gitnexus!.events).toEqual(['PreToolUse', 'PostToolUse', 'Stop', 'SessionStart']);
    expect(gitnexus!.matchers).toEqual(['Bash|Edit', 'Edit']);
    expect(gitnexus!.displayConfigPath).toBe('~/.claude/settings.json');
    expect(gitnexus!.riskLevel).toBe('warn');
    expect(gitnexus!.conflicts.map((c) => c.code)).toEqual(
      expect.arrayContaining(['blocking_stop', 'pre_tool_overlap']),
    );
    expect(gitnexus!.conflicts.find((c) => c.code === 'blocking_stop')?.level).toBe('warn');
    expect(gitnexus!.conflicts.find((c) => c.code === 'pre_tool_overlap')).toMatchObject({
      level: 'info',
      label: '上下文增强',
    });

    // Check Claude Vigil aggregation
    const claudeVigil = snapshot.items.find(
      (i) => i.agentType === 'claude-code' && i.isVigil,
    );
    expect(claudeVigil).toBeDefined();
    expect(claudeVigil!.name).toBe('Vigil (agent-pulse)');
    expect(claudeVigil!.entryCount).toBe(2);
    expect(claudeVigil!.riskLevel).toBe('none');
    expect(claudeVigil!.conflicts).toEqual([]);
    expect(claudeVigil!.canMute).toBe(false);
    expect(claudeVigil!.canUninstall).toBe(false);

    // Check Claude plugin hook & telemetry info classification
    const pilot = snapshot.items.find(
      (i) => i.agentType === 'claude-code' && i.originKind === 'plugin',
    );
    expect(pilot).toBeDefined();
    expect(pilot!.pluginName).toBe('pilot-ext');
    expect(pilot!.riskLevel).toBe('info');
    expect(pilot!.conflicts[0]?.code).toBe('dual_telemetry');

    // Check Codex, WorkBuddy, DSH, Copilot, Pi presence
    expect(snapshot.items.some((i) => i.agentType === 'codex' && i.name === 'herdr-agent-state.sh')).toBe(true);
    expect(snapshot.items.some((i) => i.agentType === 'workbuddy' && i.name === 'audit.sh')).toBe(true);
    expect(snapshot.items.some((i) => i.agentType === 'dsh' && i.name === 'guard.py')).toBe(true);

    const copilotExt = snapshot.items.find(
      (i) => i.agentType === 'copilot' && i.name === 'security-scan.json',
    );
    expect(copilotExt).toBeDefined();
    expect(copilotExt!.conflicts.some((c) => c.code === 'pre_tool_overlap')).toBe(true);

    expect(snapshot.items.some((i) => i.agentType === 'pi' && i.name === 'agent-pulse-beacon.ts' && i.isVigil)).toBe(true);
    expect(snapshot.items.some((i) => i.agentType === 'pi' && i.name === 'context-guard.ts' && i.originKind === 'pi_extension')).toBe(true);
    expect(snapshot.items.some((i) => i.agentType === 'pi' && i.name === 'my-dir-ext' && i.originKind === 'pi_extension')).toBe(true);
    expect(snapshot.items.some((i) => i.name === '.DS_Store')).toBe(false);
  });

  it('protects Vigil own hooks from mute and uninstall', async () => {
    const home = createTempHome();
    const agyHooksPath = join(home, '.gemini', 'config', 'hooks.json');
    writeJson(agyHooksPath, {
      'agent-pulse': {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'node /opt/vigil/dist/app/cli.js hook agy' }] }],
      },
    });

    const registry = new FsLocalHookRegistry({ homeDir: home });
    const snap = await registry.inspectSnapshot({ nowMs: 1000 });
    const vigilHook = snap.items.find((i) => i.isVigil)!;

    const muteRes = await registry.mutateHook({ hookId: vigilHook.id, action: 'mute', nowMs: 2000 });
    expect(muteRes.ok).toBe(false);
    expect(muteRes.message).toBe('Vigil 自身 Hook 请在上方「已接入工具」开关中管理');

    const uninstallRes = await registry.mutateHook({ hookId: vigilHook.id, action: 'uninstall', nowMs: 3000 });
    expect(uninstallRes.ok).toBe(false);
    expect(uninstallRes.message).toBe('Vigil 自身 Hook 请在上方「已接入工具」开关中管理');

    const rawAfter = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect(rawAfter['agent-pulse']).toBeDefined();
  });

  it('completes mute -> restore -> uninstall lifecycle for Antigravity named-group JSON', async () => {
    const home = createTempHome();
    const agyHooksPath = join(home, '.gemini', 'config', 'hooks.json');
    writeJson(agyHooksPath, {
      'agent-pulse': {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'node /opt/vigil/dist/app/cli.js hook agy' }] }],
      },
      'context-compact-reminder': {
        PreInvocation: [{ type: 'command', command: 'bash ~/.gemini/remind.sh' }],
        Stop: [{ type: 'command', command: 'bash ~/.gemini/remind.sh --stop' }],
      },
    });

    const registry = new FsLocalHookRegistry({ homeDir: home });
    const initial = await registry.inspectSnapshot({ nowMs: 1000 });
    const target = initial.items.find((i) => i.name === 'context-compact-reminder')!;

    // 1. Mute
    const muteRes = await registry.mutateHook({ hookId: target.id, action: 'mute', nowMs: 2000 });
    expect(muteRes.ok).toBe(true);
    expect(muteRes.snapshot.summary.mutedCount).toBe(1);

    const mutedView = muteRes.snapshot.items.find((i) => i.id === target.id)!;
    expect(mutedView.status).toBe('muted');
    expect(mutedView.mutedAt).toBe(2000);
    expect(mutedView.canMute).toBe(true);
    expect(mutedView.canUninstall).toBe(true);

    const afterMuteJson = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect(afterMuteJson['context-compact-reminder']).toBeUndefined();
    expect(afterMuteJson['agent-pulse']).toBeDefined();

    // 2. Restore
    const restoreRes = await registry.mutateHook({ hookId: target.id, action: 'restore', nowMs: 3000 });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.snapshot.summary.mutedCount).toBe(0);
    const restoredView = restoreRes.snapshot.items.find((i) => i.id === target.id)!;
    expect(restoredView.status).toBe('active');

    const afterRestoreJson = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect(afterRestoreJson['context-compact-reminder']).toEqual({
      PreInvocation: [{ type: 'command', command: 'bash ~/.gemini/remind.sh' }],
      Stop: [{ type: 'command', command: 'bash ~/.gemini/remind.sh --stop' }],
    });

    // 3. Uninstall
    const uninstallRes = await registry.mutateHook({ hookId: target.id, action: 'uninstall', nowMs: 4000 });
    expect(uninstallRes.ok).toBe(true);
    expect(uninstallRes.message).toBe('已卸载并备份至 ~/.vigil/backups/hooks/');
    expect(uninstallRes.snapshot.items.some((i) => i.id === target.id)).toBe(false);

    const afterUninstallJson = JSON.parse(readFileSync(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect(afterUninstallJson['context-compact-reminder']).toBeUndefined();
    expect(afterUninstallJson['agent-pulse']).toBeDefined();

    const backupFile = join(home, '.vigil', 'backups', 'hooks', `4000-${target.id}.json`);
    expect(existsSync(backupFile)).toBe(true);
  });

  it('completes mute -> restore -> uninstall lifecycle for Claude event-map while preserving unrelated keys and sibling hooks', async () => {
    const home = createTempHome();
    const claudeSettingsPath = join(home, '.claude', 'settings.json');
    const originalSettings = {
      env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16384' },
      permissions: { allow: ['Bash(git status)'] },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'node /opt/vigil/dist/app/cli.js hook claude' },
              { type: 'command', command: 'node ~/.claude/hooks/gitnexus-hook.cjs --pre', timeout: 10 },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              { type: 'command', command: 'node ~/.claude/hooks/gitnexus-hook.cjs --stop' },
            ],
          },
        ],
      },
    };
    writeJson(claudeSettingsPath, originalSettings);

    const registry = new FsLocalHookRegistry({ homeDir: home });
    const initial = await registry.inspectSnapshot({ nowMs: 1000 });
    const gitnexus = initial.items.find((i) => i.name === 'gitnexus-hook.cjs')!;

    // 1. Mute
    const muteRes = await registry.mutateHook({ hookId: gitnexus.id, action: 'mute', nowMs: 2000 });
    expect(muteRes.ok).toBe(true);
    expect(muteRes.snapshot.items.find((i) => i.id === gitnexus.id)?.status).toBe('muted');

    const afterMute = JSON.parse(readFileSync(claudeSettingsPath, 'utf8')) as {
      env: unknown;
      permissions: unknown;
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    expect(afterMute.env).toEqual(originalSettings.env);
    expect(afterMute.permissions).toEqual(originalSettings.permissions);
    // Stop event should be deleted when empty; PreToolUse should still retain Vigil's hook in the Bash matcher block
    expect(afterMute.hooks.Stop).toBeUndefined();
    expect(afterMute.hooks.PreToolUse).toHaveLength(1);
    expect(afterMute.hooks.PreToolUse![0]!.matcher).toBe('Bash');
    expect(afterMute.hooks.PreToolUse![0]!.hooks).toEqual([
      { type: 'command', command: 'node /opt/vigil/dist/app/cli.js hook claude' },
    ]);

    // 2. Restore
    const restoreRes = await registry.mutateHook({ hookId: gitnexus.id, action: 'restore', nowMs: 3000 });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.snapshot.items.find((i) => i.id === gitnexus.id)?.status).toBe('active');

    const afterRestore = JSON.parse(readFileSync(claudeSettingsPath, 'utf8')) as typeof originalSettings;
    expect(afterRestore).toEqual(originalSettings);

    // 3. Uninstall
    const uninstallRes = await registry.mutateHook({ hookId: gitnexus.id, action: 'uninstall', nowMs: 4000 });
    expect(uninstallRes.ok).toBe(true);
    expect(uninstallRes.snapshot.items.some((i) => i.id === gitnexus.id)).toBe(false);

    const afterUninstall = JSON.parse(readFileSync(claudeSettingsPath, 'utf8')) as typeof afterMute;
    expect(afterUninstall.env).toEqual(originalSettings.env);
    expect(afterUninstall.hooks.Stop).toBeUndefined();
    expect(afterUninstall.hooks.PreToolUse![0]!.hooks).toHaveLength(1);

    const backupFile = join(home, '.vigil', 'backups', 'hooks', `4000-${gitnexus.id}.json`);
    expect(existsSync(backupFile)).toBe(true);
  });

  it('completes mute -> restore -> uninstall lifecycle for Copilot hook files and Pi extensions (including muted uninstall)', async () => {
    const home = createTempHome();
    const copilotPath = join(home, '.copilot', 'hooks', 'custom-check.json');
    const copilotRaw = `{
  "hooks": {
    "preToolUse": [
      { "type": "bash", "bash": "~/.copilot/check.sh", "timeoutSec": 15 }
    ]
  }
}\n`;
    writeText(copilotPath, copilotRaw);

    const piFilePath = join(home, '.pi', 'agent', 'extensions', 'custom-guard.ts');
    writeText(piFilePath, 'export const guard = true;\n');

    const piDirPath = join(home, '.pi', 'agent', 'extensions', 'team-kit');
    writeText(join(piDirPath, 'index.ts'), 'export const teamKit = 1;\n');

    const registry = new FsLocalHookRegistry({ homeDir: home });
    const initial = await registry.inspectSnapshot({ nowMs: 1000 });
    const copilotItem = initial.items.find((i) => i.agentType === 'copilot' && i.name === 'custom-check.json')!;
    const piFileItem = initial.items.find((i) => i.agentType === 'pi' && i.name === 'custom-guard.ts')!;
    const piDirItem = initial.items.find((i) => i.agentType === 'pi' && i.name === 'team-kit')!;

    // Copilot: mute -> restore -> uninstall
    await registry.mutateHook({ hookId: copilotItem.id, action: 'mute', nowMs: 2000 });
    expect(existsSync(copilotPath)).toBe(false);

    const snapCopilotMuted = await registry.inspectSnapshot({ nowMs: 2100 });
    expect(snapCopilotMuted.items.find((i) => i.id === copilotItem.id)?.status).toBe('muted');

    await registry.mutateHook({ hookId: copilotItem.id, action: 'restore', nowMs: 3000 });
    expect(existsSync(copilotPath)).toBe(true);
    expect(readFileSync(copilotPath, 'utf8')).toBe(copilotRaw);

    await registry.mutateHook({ hookId: copilotItem.id, action: 'uninstall', nowMs: 4000 });
    expect(existsSync(copilotPath)).toBe(false);
    expect(existsSync(join(home, '.vigil', 'backups', 'hooks', `4000-${copilotItem.id}.json`))).toBe(true);

    // Pi file: mute -> restore -> uninstall
    await registry.mutateHook({ hookId: piFileItem.id, action: 'mute', nowMs: 5000 });
    expect(existsSync(piFilePath)).toBe(false);
    expect(readdirSync(join(home, '.vigil', 'muted-pi-extensions'))).toContain(
      `${piFileItem.id}-custom-guard.ts`,
    );

    await registry.mutateHook({ hookId: piFileItem.id, action: 'restore', nowMs: 6000 });
    expect(existsSync(piFilePath)).toBe(true);
    expect(readFileSync(piFilePath, 'utf8')).toBe('export const guard = true;\n');

    await registry.mutateHook({ hookId: piFileItem.id, action: 'uninstall', nowMs: 7000 });
    expect(existsSync(piFilePath)).toBe(false);
    expect(existsSync(join(home, '.vigil', 'backups', 'hooks', '7000-pi-custom-guard.ts'))).toBe(true);

    // Pi directory: mute -> uninstall while still muted
    await registry.mutateHook({ hookId: piDirItem.id, action: 'mute', nowMs: 8000 });
    expect(existsSync(piDirPath)).toBe(false);

    const uninstallMutedDir = await registry.mutateHook({
      hookId: piDirItem.id,
      action: 'uninstall',
      nowMs: 9000,
    });
    expect(uninstallMutedDir.ok).toBe(true);
    expect(uninstallMutedDir.snapshot.items.some((i) => i.id === piDirItem.id)).toBe(false);
    expect(
      existsSync(join(home, '.vigil', 'backups', 'hooks', '9000-pi-team-kit', 'index.ts')),
    ).toBe(true);
    expect(
      existsSync(join(home, '.vigil', 'muted-pi-extensions', `${piDirItem.id}-team-kit`)),
    ).toBe(false);
  });
});

describe('classifyLocalHookConflicts', () => {
  function toItem(
    id: string,
    input: Parameters<typeof classifyLocalHookConflicts>[0],
  ): LocalHookItem {
    const { riskLevel, conflicts } = classifyLocalHookConflicts(input);
    return {
      id,
      name: input.name,
      agentType: 'claude-code',
      originKind: input.pluginName ? 'plugin' : 'user_config',
      ...(input.pluginName ? { pluginName: input.pluginName } : {}),
      status: input.status,
      isVigil: input.isVigil,
      events: input.events,
      matchers: [],
      commandPreview: input.commandPreview,
      ...(input.scriptPath ? { scriptPath: input.scriptPath } : {}),
      configPath: '/tmp/settings.json',
      displayConfigPath: '~/.claude/settings.json',
      entryCount: input.events.length,
      riskLevel,
      conflicts,
      canMute: !input.isVigil,
      canUninstall: !input.isVigil,
    };
  }

  it('classifies known read-only telemetry hooks on Stop as info without inflating conflict/blocking counts', () => {
    const claudePilot = toItem('claude-pilot', {
      isVigil: false,
      status: 'active',
      name: 'claude-code-loongsuite-pilot-hook.sh',
      commandPreview: 'bash ~/.claude/hooks/claude-code-loongsuite-pilot-hook.sh',
      events: ['Stop'],
    });
    expect(claudePilot.riskLevel).toBe('info');
    expect(claudePilot.conflicts).toEqual([
      expect.objectContaining({ code: 'dual_telemetry', level: 'info', label: '第三方监听' }),
    ]);

    const codexPilot = toItem('codex-pilot', {
      isVigil: false,
      status: 'active',
      name: 'codex-loongsuite-pilot-hook.sh',
      commandPreview: 'bash ~/.codex/hooks/codex-loongsuite-pilot-hook.sh',
      events: ['Stop'],
    });
    expect(codexPilot.riskLevel).toBe('info');
    expect(codexPilot.conflicts).toEqual([
      expect.objectContaining({ code: 'dual_telemetry', level: 'info', label: '第三方监听' }),
    ]);

    const snapshot = buildLocalHooksSnapshot([claudePilot, codexPilot], 1000);
    expect(snapshot.summary.conflictCount).toBe(0);
    expect(snapshot.summary.blockingStopCount).toBe(0);
  });

  it('classifies memory plugin hooks (thedotmack / claude-mem) on Stop as info memory/listener plugin', () => {
    const memoryHook = toItem('claude-mem', {
      isVigil: false,
      status: 'active',
      name: 'worker-hook',
      pluginName: 'thedotmack',
      commandPreview: 'node ~/.claude/plugins/thedotmack/claude-mem.js',
      events: ['SessionStart', 'Stop', 'PostToolUse'],
    });
    expect(memoryHook.riskLevel).toBe('info');
    expect(memoryHook.conflicts).toEqual([
      expect.objectContaining({
        code: 'dual_telemetry',
        level: 'info',
        label: '记忆 / 监听插件',
      }),
    ]);

    const snapshot = buildLocalHooksSnapshot([memoryHook], 1000);
    expect(snapshot.summary.conflictCount).toBe(0);
    expect(snapshot.summary.blockingStopCount).toBe(0);
  });

  it('classifies gitnexus PreToolUse/PostToolUse hook as info context enrichment', () => {
    const gitnexus = toItem('gitnexus', {
      isVigil: false,
      status: 'active',
      name: 'gitnexus-hook.cjs',
      commandPreview: 'node ~/.claude/hooks/gitnexus-hook.cjs',
      events: ['PreToolUse', 'PostToolUse'],
    });
    expect(gitnexus.riskLevel).toBe('info');
    expect(gitnexus.conflicts).toEqual([
      expect.objectContaining({
        code: 'pre_tool_overlap',
        level: 'info',
        label: '上下文增强',
      }),
    ]);

    const snapshot = buildLocalHooksSnapshot([gitnexus], 1000);
    expect(snapshot.summary.conflictCount).toBe(0);
    expect(snapshot.summary.blockingStopCount).toBe(0);
  });

  it('still warns on compact overlap, escalates explicit Stop blockers to high, and warns on unknown Stop hooks', () => {
    const billion = toItem('billion', {
      isVigil: false,
      status: 'active',
      name: 'billion-context',
      commandPreview: 'node /opt/billion-context/hook.js',
      events: ['PreInvocation', 'Stop'],
    });
    expect(billion.riskLevel).toBe('warn');
    expect(billion.conflicts.some((c) => c.code === 'compact_overlap' && c.level === 'warn')).toBe(
      true,
    );

    const ralph = toItem('ralph', {
      isVigil: false,
      status: 'active',
      name: 'ralph-stop-blocker.sh',
      commandPreview: 'bash ~/.claude/hooks/ralph-stop-blocker.sh',
      events: ['Stop'],
    });
    expect(ralph.riskLevel).toBe('high');
    expect(ralph.conflicts).toEqual([
      expect.objectContaining({
        code: 'blocking_stop',
        level: 'high',
        label: '可能阻断结束',
        reason: expect.stringContaining('continue: false'),
      }),
    ]);

    const customStop = toItem('custom-stop', {
      isVigil: false,
      status: 'active',
      name: 'my-stop.sh',
      commandPreview: 'bash ~/.claude/hooks/my-stop.sh',
      events: ['Stop'],
    });
    expect(customStop.riskLevel).toBe('warn');
    expect(customStop.conflicts).toEqual([
      expect.objectContaining({
        code: 'blocking_stop',
        level: 'warn',
        label: '挂载结束钩子',
        reason: expect.stringContaining('block 或 continue: false'),
      }),
    ]);

    const snapshot = buildLocalHooksSnapshot([billion, ralph, customStop], 1000);
    expect(snapshot.summary.conflictCount).toBe(3);
    expect(snapshot.summary.blockingStopCount).toBe(3);
  });
});
