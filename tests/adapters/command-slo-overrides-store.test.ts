import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CommandSloOverridesStore } from '../../src/adapters/smartflow/command-slo-overrides-store.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-cmd-slo-overrides-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CommandSloOverridesStore', () => {
  it('defaults to strict_deadlock_only with empty overrides and supports sensitivity persistence', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'command-slo-overrides.json');
    const now = 1_700_000_000_000;

    const store = new CommandSloOverridesStore({ filePath, now: () => now });
    expect(store.getSensitivity()).toBe('strict_deadlock_only');
    expect(store.getSnapshot(now)).toEqual({
      sensitivity: 'strict_deadlock_only',
      overrides: [],
    });

    const updated = store.setSensitivity('balanced');
    expect(updated.sensitivity).toBe('balanced');

    const reloaded = new CommandSloOverridesStore({ filePath, now: () => now });
    expect(reloaded.getSensitivity()).toBe('balanced');
  });

  it('persists snooze_24h and whitelist_project overrides, prunes expired entries, and supports global wildcard', () => {
    let now = 1_700_000_000_000;
    const dir = makeTempDir();
    const filePath = join(dir, 'command-slo-overrides.json');

    const store = new CommandSloOverridesStore({ filePath, now: () => now });
    store.suppressCommand({
      projectKey: '/Users/dev/AlphaApp',
      commandKey: 'npm run build',
      mode: 'snooze_24h',
      durationMs: 60_000,
    });
    store.suppressCommand({
      projectKey: '/Users/dev/BetaApp',
      commandKey: 'script:sync.py',
      mode: 'whitelist_project',
    });
    store.suppressCommand({
      projectKey: '*',
      commandKey: 'git fetch',
      mode: 'whitelist_project',
    });

    expect(store.isSuppressed({ projectKey: 'alphaapp', commandKey: 'npm run build' })).toBe(true);
    expect(store.isSuppressed({ projectKey: 'other', commandKey: 'npm run build' })).toBe(false);
    expect(store.isSuppressed({ projectKey: 'betaapp', commandKey: 'script:sync.py' })).toBe(true);
    expect(store.isSuppressed({ projectKey: 'any-project', commandKey: 'git fetch' })).toBe(true);

    // Reload from disk verifies persistence
    const reloaded = new CommandSloOverridesStore({ filePath, now: () => now });
    expect(reloaded.listOverrides(now)).toHaveLength(3);

    // Advance past 60s snooze_24h TTL -> automatically pruned
    now += 61_000;
    expect(reloaded.isSuppressed({ projectKey: 'alphaapp', commandKey: 'npm run build' })).toBe(false);
    expect(reloaded.isSuppressed({ projectKey: 'betaapp', commandKey: 'script:sync.py' })).toBe(true);
    expect(reloaded.listOverrides(now)).toHaveLength(2);

    // Remove single and clear all
    reloaded.removeOverride('betaapp::script:sync.py');
    expect(reloaded.listOverrides(now)).toHaveLength(1);
    reloaded.clearAllOverrides();
    expect(reloaded.listOverrides(now)).toHaveLength(0);

    const disk = JSON.parse(readFileSync(filePath, 'utf8')) as { overrides: unknown[] };
    expect(disk.overrides).toEqual([]);
  });

  it('bounds in-memory mutedCallKeys with FIFO eviction (max 500)', () => {
    const store = new CommandSloOverridesStore({ memoryOnly: true });
    for (let i = 0; i < 505; i += 1) {
      store.muteCall(`call-${i}`);
    }
    expect(store.isCallMuted('call-0')).toBe(false);
    expect(store.isCallMuted('call-4')).toBe(false);
    expect(store.isCallMuted('call-5')).toBe(true);
    expect(store.isCallMuted('call-504')).toBe(true);
  });

  it('tolerates corrupted JSON files gracefully without throwing', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'command-slo-overrides.json');
    writeFileSync(filePath, '{ not valid json', 'utf8');

    let capturedError: unknown;
    const store = new CommandSloOverridesStore({
      filePath,
      onError: (err) => {
        capturedError = err;
      },
    });
    expect(capturedError).toBeDefined();
    expect(store.getSensitivity()).toBe('strict_deadlock_only');
    expect(store.listOverrides()).toEqual([]);
  });
});
