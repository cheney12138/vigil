import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { LlmConfigManager } from '../../src/adapters/diagnoser/index.js';
import { installClaudeHook } from '../../src/app/claude-hook.js';
import { SourceRegistry } from '../../src/app/daemon/source-registry.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-ccswitch-drift-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  probe: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// 1. CC Switch Read-Only SQLite Auto-Discovery
// ============================================================================

describe('LlmConfigManager CC Switch auto-discovery', () => {
  it('skips silently when cc-switch.db is missing or corrupted', async () => {
    const homeDir = await makeTempDir('vigil-cc-missing-');
    const missingMgr = new LlmConfigManager({ homeDir, env: {} });
    expect(missingMgr.getSnapshot().profiles).toEqual([]);

    const ccDir = path.join(homeDir, '.cc-switch');
    await mkdir(ccDir, { recursive: true });
    const dbPath = path.join(ccDir, 'cc-switch.db');
    await writeFile(dbPath, 'not-a-valid-sqlite-database', 'utf8');

    const corruptedMgr = new LlmConfigManager({ homeDir, env: {} });
    expect(corruptedMgr.getSnapshot().profiles).toEqual([]);
  });

  it('discovers providers and proxy_config without leaking plaintext secrets and resolves active diagnosis', async () => {
    const homeDir = await makeTempDir('vigil-cc-full-');
    const ccDir = path.join(homeDir, '.cc-switch');
    await mkdir(ccDir, { recursive: true });
    const dbPath = path.join(ccDir, 'cc-switch.db');

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE proxy_config (
          app_type TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          listen_address TEXT,
          listen_port INTEGER
        );
        CREATE TABLE providers (
          id TEXT PRIMARY KEY,
          app_type TEXT NOT NULL,
          name TEXT NOT NULL,
          settings_config TEXT NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 0
        );
      `);

      // proxy_config: enabled claude + enabled codex (0.0.0.0) + disabled claude-2 + unsupported gemini
      const insertProxy = db.prepare(
        'INSERT INTO proxy_config (app_type, enabled, listen_address, listen_port) VALUES (?, ?, ?, ?)',
      );
      insertProxy.run('claude', 1, '127.0.0.1', 15721);
      insertProxy.run('codex', 1, '0.0.0.0', 18080);
      insertProxy.run('opencode', 0, '127.0.0.1', 19000);
      insertProxy.run('gemini', 1, '127.0.0.1', 19001);

      const insertProvider = db.prepare(
        'INSERT INTO providers (id, app_type, name, settings_config, is_current) VALUES (?, ?, ?, ?, ?)',
      );

      // Non-current OpenCode provider
      insertProvider.run(
        'zhipu-opencode',
        'opencode',
        'GLM Coding',
        JSON.stringify({
          options: {
            baseURL: 'https://open.bigmodel.cn/api/paas/v4',
            apiKey: 'sk-opencode-secret-3344',
          },
          models: {
            'glm-4.5': { name: 'GLM 4.5' },
            'glm-4.5-air': { name: 'GLM 4.5 Air' },
          },
        }),
        0,
      );

      // Current Claude env provider (should be ordered before non-current providers)
      insertProvider.run(
        'deepseek-claude',
        'claude',
        'DeepSeek Anthropic',
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'sk-cc-claude-secret-9988',
            ANTHROPIC_MODEL: 'deepseek-chat',
            ANTHROPIC_SMALL_FAST_MODEL: 'deepseek-chat',
          },
        }),
        1,
      );

      // Codex TOML + auth provider
      insertProvider.run(
        'openai-codex',
        'codex',
        'Codex Relay',
        JSON.stringify({
          config: [
            'model = "gpt-5.3-codex"',
            'model_provider = "relay"',
            '',
            '[model_providers.relay]',
            'name = "Relay"',
            'base_url = "https://codex-relay.local/v1"',
            'wire_api = "responses"',
          ].join('\n'),
          auth: {
            OPENAI_API_KEY: 'sk-cc-codex-secret-5566',
          },
        }),
        0,
      );

      // Duplicate (apiFormat, baseUrl, secret) -> should be deduplicated
      insertProvider.run(
        'deepseek-claude-dup',
        'claude',
        'DeepSeek Anthropic Duplicate',
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'sk-cc-claude-secret-9988',
            ANTHROPIC_MODEL: 'deepseek-chat',
          },
        }),
        0,
      );

      // Unusable OAuth-only gemini row -> skipped
      insertProvider.run(
        'gemini-oauth',
        'gemini',
        'Gemini OAuth',
        JSON.stringify({ authMode: 'oauth' }),
        0,
      );

      // Corrupted JSON settings_config -> skipped silently
      insertProvider.run('broken-json', 'claude', 'Broken', '{not-json', 0);
    } finally {
      db.close();
    }

    const manager = new LlmConfigManager({ homeDir, env: {} });
    const snapshot = manager.getSnapshot();
    const serialized = JSON.stringify(snapshot);

    // Security redline: zero plaintext secrets in snapshot
    expect(serialized).not.toContain('sk-cc-claude-secret-9988');
    expect(serialized).not.toContain('sk-cc-codex-secret-5566');
    expect(serialized).not.toContain('sk-opencode-secret-3344');

    const ccProfiles = snapshot.profiles.filter((p) => p.source === 'cc-switch');
    // 2 enabled proxies (claude, codex) + 3 unique valid providers
    expect(ccProfiles).toHaveLength(5);

    const claudeProxy = ccProfiles.find((p) => p.id === 'discovered:cc-switch:proxy:claude');
    expect(claudeProxy).toMatchObject({
      name: 'CC Switch 本地代理（Claude）',
      apiFormat: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:15721',
      defaultModel: 'claude-haiku-4-5',
      readOnly: true,
    });

    const codexProxy = ccProfiles.find((p) => p.id === 'discovered:cc-switch:proxy:codex');
    expect(codexProxy).toMatchObject({
      name: 'CC Switch 本地代理（Codex）',
      apiFormat: 'openai-responses',
      baseUrl: 'http://127.0.0.1:18080/v1',
      defaultModel: 'gpt-4.1-mini',
      readOnly: true,
    });

    const claudeProvider = ccProfiles.find(
      (p) => p.id === 'discovered:cc-switch:claude:deepseek-claude',
    );
    expect(claudeProvider).toMatchObject({
      name: 'DeepSeek Anthropic（CC Switch · 当前）',
      apiFormat: 'anthropic-messages',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModel: 'deepseek-chat',
      hasApiKey: true,
      maskedApiKey: 'sk-c***9988',
      readOnly: true,
    });

    const codexProvider = ccProfiles.find(
      (p) => p.id === 'discovered:cc-switch:codex:openai-codex',
    );
    expect(codexProvider).toMatchObject({
      name: 'Codex Relay（CC Switch）',
      apiFormat: 'openai-responses',
      baseUrl: 'https://codex-relay.local/v1',
      defaultModel: 'gpt-5.3-codex',
      hasApiKey: true,
      maskedApiKey: 'sk-c***5566',
      readOnly: true,
    });

    const opencodeProvider = ccProfiles.find(
      (p) => p.id === 'discovered:cc-switch:opencode:zhipu-opencode',
    );
    expect(opencodeProvider).toMatchObject({
      name: 'GLM Coding（CC Switch）',
      apiFormat: 'openai-completions',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      defaultModel: 'glm-4.5',
      hasApiKey: true,
      maskedApiKey: 'sk-o***3344',
      readOnly: true,
    });
    expect(opencodeProvider?.models.map((m) => m.id)).toEqual(['glm-4.5', 'glm-4.5-air']);

    // Deduplicated duplicate provider is omitted
    expect(
      ccProfiles.some((p) => p.id === 'discovered:cc-switch:claude:deepseek-claude-dup'),
    ).toBe(false);

    // is_current provider ordered before non-current providers
    const providerIds = ccProfiles
      .filter((p) => !p.id.includes(':proxy:'))
      .map((p) => p.id);
    expect(providerIds[0]).toBe('discovered:cc-switch:claude:deepseek-claude');

    // resolveActiveDiagnosis picks CC Switch fallback when no higher-priority source exists
    const resolved = manager.resolveActiveDiagnosis();
    expect(resolved).toBeDefined();
    expect(resolved?.source).toBe('cc-switch');
    // Local proxy or keyed current provider is selected with real secret if provider
    expect(resolved?.profileId).toBe('discovered:cc-switch:proxy:claude');
  });

  it('prefers keyed cc-switch provider for active diagnosis when proxy_config is absent and handles older schemas without is_current', async () => {
    const homeDir = await makeTempDir('vigil-cc-legacy-');
    const ccDir = path.join(homeDir, '.cc-switch');
    await mkdir(ccDir, { recursive: true });
    const dbPath = path.join(ccDir, 'cc-switch.db');

    const db = new DatabaseSync(dbPath);
    try {
      // Legacy schema: no proxy_config table and no is_current column
      db.exec(`
        CREATE TABLE providers (
          id TEXT PRIMARY KEY,
          app_type TEXT NOT NULL,
          name TEXT NOT NULL,
          settings_config TEXT NOT NULL
        );
      `);
      db.prepare(
        'INSERT INTO providers (id, app_type, name, settings_config) VALUES (?, ?, ?, ?)',
      ).run(
        'legacy-claude',
        'claude',
        'Legacy Claude',
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://legacy-proxy.local/anthropic',
            ANTHROPIC_API_KEY: 'sk-legacy-key-1234',
            ANTHROPIC_MODEL: 'claude-sonnet-4-5',
          },
        }),
      );
    } finally {
      db.close();
    }

    const manager = new LlmConfigManager({ homeDir, env: {} });
    const snapshot = manager.getSnapshot();
    const ccProfiles = snapshot.profiles.filter((p) => p.source === 'cc-switch');
    expect(ccProfiles).toHaveLength(1);
    expect(ccProfiles[0]?.name).toBe('Legacy Claude（CC Switch）');

    const resolved = manager.resolveActiveDiagnosis();
    expect(resolved).toMatchObject({
      profileId: 'discovered:cc-switch:claude:legacy-claude',
      baseUrl: 'https://legacy-proxy.local/anthropic',
      model: 'claude-sonnet-4-5',
      apiFormat: 'anthropic-messages',
      apiKey: 'sk-legacy-key-1234',
    });
  });
});

// ============================================================================
// 2. SourceRegistry Hook Drift Detection & Dismissal
// ============================================================================

describe('SourceRegistry hook drift detection & dismissal', () => {
  async function createRegistryEnv() {
    const homeDir = await makeTempDir('vigil-drift-home-');
    const stateDir = path.join(homeDir, '.agentpulse');
    const claudeDir = path.join(homeDir, '.claude');
    const claudeSettingsPath = path.join(claudeDir, 'settings.json');
    await mkdir(stateDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await writeFile(claudeSettingsPath, JSON.stringify({ env: {} }, null, 2), 'utf8');

    const makeRegistry = () =>
      new SourceRegistry({
        tailers: {},
        homeDir,
        stateDir,
        claudeRoot: claudeDir,
        claudeSettingsPath,
        cliDistPath: '/opt/vigil/cli.js',
      });

    return { homeDir, stateDir, claudeDir, claudeSettingsPath, makeRegistry };
  }

  it('persists hookExpected on install_hook, preserves it across set_monitoring, detects external wipe across restarts, and clears on reinstall', async () => {
    const { stateDir, claudeSettingsPath, makeRegistry } = await createRegistryEnv();
    const registry = makeRegistry();

    const installRes = await registry.applyControl({
      sourceId: 'claude-code',
      op: 'install_hook',
    });
    expect(installRes.ok).toBe(true);

    // Toggle monitoring off and back on — must preserve hookExpected: true
    await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_monitoring',
      enabled: false,
    });
    await registry.applyControl({
      sourceId: 'claude-code',
      op: 'set_monitoring',
      enabled: true,
    });

    const sourcesRaw = JSON.parse(
      await readFile(path.join(stateDir, 'sources.json'), 'utf8'),
    ) as Record<string, { monitoringEnabled: boolean; hookExpected?: boolean }>;
    expect(sourcesRaw['claude-code']).toEqual({
      monitoringEnabled: true,
      hookExpected: true,
    });

    // Simulate CC Switch overwriting ~/.claude/settings.json without Vigil's hooks
    await writeFile(
      claudeSettingsPath,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721' } }, null, 2),
      'utf8',
    );

    const driftedInCurrent = registry
      .getStatuses()
      .find((s) => s.id === 'claude-code');
    expect(driftedInCurrent?.detectedOnDisk).toBe(true);
    expect(driftedInCurrent?.hookInstalled).toBe(false);
    expect(driftedInCurrent?.hookDrifted).toBe(true);

    // Re-instantiate SourceRegistry with same stateDir -> drift still detected
    const restartedRegistry = makeRegistry();
    const driftedAfterRestart = restartedRegistry
      .getStatuses()
      .find((s) => s.id === 'claude-code');
    expect(driftedAfterRestart?.hookInstalled).toBe(false);
    expect(driftedAfterRestart?.hookDrifted).toBe(true);

    // Re-installing hook clears hookDrifted
    const reinstallRes = await restartedRegistry.applyControl({
      sourceId: 'claude-code',
      op: 'install_hook',
    });
    expect(reinstallRes.ok).toBe(true);
    const repaired = restartedRegistry
      .getStatuses()
      .find((s) => s.id === 'claude-code');
    expect(repaired?.hookInstalled).toBe(true);
    expect(repaired?.hookDrifted).toBeUndefined();
  });

  it('does NOT flag drift after explicit uninstall_hook and clears drift permanently on dismiss_hook_drift', async () => {
    const { stateDir, claudeSettingsPath, makeRegistry } = await createRegistryEnv();
    const registry = makeRegistry();

    await registry.applyControl({ sourceId: 'claude-code', op: 'install_hook' });
    const uninstallRes = await registry.applyControl({
      sourceId: 'claude-code',
      op: 'uninstall_hook',
    });
    expect(uninstallRes.ok).toBe(true);

    const afterUninstall = registry
      .getStatuses()
      .find((s) => s.id === 'claude-code');
    expect(afterUninstall?.hookInstalled).toBe(false);
    expect(afterUninstall?.hookDrifted).toBeUndefined();

    // Now install again, externally wipe, then dismiss
    await registry.applyControl({ sourceId: 'claude-code', op: 'install_hook' });
    await writeFile(claudeSettingsPath, JSON.stringify({ env: {} }, null, 2), 'utf8');
    expect(
      registry.getStatuses().find((s) => s.id === 'claude-code')?.hookDrifted,
    ).toBe(true);

    const dismissRes = await registry.applyControl({
      sourceId: 'claude-code',
      op: 'dismiss_hook_drift',
    });
    expect(dismissRes.ok).toBe(true);
    expect(
      registry.getStatuses().find((s) => s.id === 'claude-code')?.hookDrifted,
    ).toBeUndefined();

    // Persisted across restart
    const sourcesRaw = JSON.parse(
      await readFile(path.join(stateDir, 'sources.json'), 'utf8'),
    ) as Record<string, { hookExpected?: boolean }>;
    expect(sourcesRaw['claude-code']?.hookExpected).toBe(false);

    const restartedRegistry = makeRegistry();
    expect(
      restartedRegistry.getStatuses().find((s) => s.id === 'claude-code')?.hookDrifted,
    ).toBeUndefined();
  });

  it('auto-learns baseline from pre-installed hook on disk and detects subsequent external removal', async () => {
    const { stateDir, claudeSettingsPath, makeRegistry } = await createRegistryEnv();

    // Pre-install hook outside SourceRegistry (no sources.json yet)
    await installClaudeHook({
      settingsPath: claudeSettingsPath,
      cliDistPath: '/opt/vigil/cli.js',
    });

    const registry = makeRegistry();
    const initialStatus = registry
      .getStatuses()
      .find((s) => s.id === 'claude-code');
    expect(initialStatus?.hookInstalled).toBe(true);
    expect(initialStatus?.hookDrifted).toBeUndefined();

    const sourcesPath = path.join(stateDir, 'sources.json');
    await waitForCondition(() => existsSync(sourcesPath), 'sources.json baseline write');

    // External tool overwrites settings.json removing hooks
    await writeFile(claudeSettingsPath, JSON.stringify({ env: {} }, null, 2), 'utf8');

    const restartedRegistry = makeRegistry();
    const drifted = restartedRegistry
      .getStatuses()
      .find((s) => s.id === 'claude-code');
    expect(drifted?.hookInstalled).toBe(false);
    expect(drifted?.hookDrifted).toBe(true);
  });
});
