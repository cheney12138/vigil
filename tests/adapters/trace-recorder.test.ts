import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensurePrivateVigilDir } from '../../src/adapters/managed-artifacts/paths.js';
import {
  FileTraceRecorder,
  defaultTraceLogDir,
  legacyTraceLogDir,
  readRecentTraceEntries,
} from '../../src/adapters/trace-recorder/index.js';

describe('trace-recorder & vigil dir permission hardening', () => {
  const tempDirs: string[] = [];
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env['HOME'];
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = originalHome;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(prefix = 'vigil-trace-test-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('uses ~/Library/Logs/Vigil as defaultTraceLogDir and ~/Library/Logs/AgentPulse as legacyTraceLogDir', () => {
    expect(defaultTraceLogDir().replace(/\\/gu, '/')).toMatch(/\/Library\/Logs\/Vigil$/u);
    expect(legacyTraceLogDir().replace(/\\/gu, '/')).toMatch(/\/Library\/Logs\/AgentPulse$/u);
  });

  it('writes traces with 0o700 log directory permissions and rotates backups', () => {
    const root = makeTempDir();
    const logDir = join(root, 'logs');
    const tracePath = join(logDir, 'daemon-trace.jsonl');

    const recorder = new FileTraceRecorder({
      filePath: tracePath,
      source: 'daemon',
      maxBytes: 180,
      maxBackups: 2,
    });

    recorder.record('daemon_boot', { step: 1, detail: 'alpha-payload-1234567890' });
    recorder.record('session_update', { step: 2, detail: 'beta-payload-1234567890' });
    recorder.record('daemon_ready', { step: 3, detail: 'gamma-payload-1234567890' });

    const dirMode = statSync(logDir).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(existsSync(tracePath)).toBe(true);
    expect(existsSync(join(logDir, 'daemon-trace.1.jsonl'))).toBe(true);

    const entries = readRecentTraceEntries({ logDir, limit: 10 });
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries.map((entry) => entry.event)).toContain('daemon_ready');
  });

  it('merges daemon-trace.jsonl and app-trace.jsonl sorted by ts, filters by lastMs/eventFilter, and deduplicates', () => {
    const logDir = makeTempDir();
    const now = Date.now();

    const daemonLines = [
      JSON.stringify({ ts: now - 10_000, iso: new Date(now - 10_000).toISOString(), pid: 101, source: 'daemon', event: 'old_event' }),
      JSON.stringify({ ts: now - 3_000, iso: new Date(now - 3_000).toISOString(), pid: 101, source: 'daemon', event: 'ipc_tick' }),
      JSON.stringify({ ts: now - 3_000, iso: new Date(now - 3_000).toISOString(), pid: 101, source: 'daemon', event: 'ipc_tick' }),
      JSON.stringify({ ts: now - 1_000, iso: new Date(now - 1_000).toISOString(), pid: 101, source: 'daemon', event: 'ipc_done' }),
    ];
    const appLines = [
      JSON.stringify({ ts: now - 2_000, iso: new Date(now - 2_000).toISOString(), pid: 202, source: 'app', event: 'ipc_panel_open' }),
      JSON.stringify({ ts: now - 500, iso: new Date(now - 500).toISOString(), pid: 202, source: 'app', event: 'ui_refresh' }),
    ];

    writeFileSync(join(logDir, 'daemon-trace.jsonl'), `${daemonLines.join('\n')}\n`, 'utf8');
    writeFileSync(join(logDir, 'app-trace.jsonl'), `${appLines.join('\n')}\n`, 'utf8');

    const recentIpc = readRecentTraceEntries({
      logDir,
      lastMs: 5_000,
      eventFilter: 'IPC',
      limit: 20,
    });

    expect(recentIpc.map((entry) => entry.event)).toEqual([
      'ipc_tick',
      'ipc_panel_open',
      'ipc_done',
    ]);
    expect(recentIpc[0]!.ts).toBeLessThan(recentIpc[1]!.ts);
    expect(recentIpc[1]!.ts).toBeLessThan(recentIpc[2]!.ts);
  });

  it('merges primary Vigil dir and legacy AgentPulse dir when logDir is omitted and deduplicates entries', () => {
    const fakeHome = makeTempDir('vigil-fake-home-');
    process.env['HOME'] = fakeHome;

    const vigilDir = join(fakeHome, 'Library', 'Logs', 'Vigil');
    const legacyDir = join(fakeHome, 'Library', 'Logs', 'AgentPulse');
    mkdirSync(vigilDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const now = Date.now();
    const sharedEntry = JSON.stringify({
      ts: now - 2_000,
      iso: new Date(now - 2_000).toISOString(),
      pid: 303,
      source: 'daemon',
      event: 'shared_boot',
    });
    const legacyOnly = JSON.stringify({
      ts: now - 3_000,
      iso: new Date(now - 3_000).toISOString(),
      pid: 301,
      source: 'hook',
      event: 'legacy_hook_event',
    });
    const vigilOnly = JSON.stringify({
      ts: now - 1_000,
      iso: new Date(now - 1_000).toISOString(),
      pid: 305,
      source: 'app',
      event: 'vigil_app_event',
    });

    writeFileSync(join(legacyDir, 'daemon-trace.jsonl'), `${legacyOnly}\n${sharedEntry}\n`, 'utf8');
    writeFileSync(join(vigilDir, 'daemon-trace.jsonl'), `${sharedEntry}\n`, 'utf8');
    writeFileSync(join(vigilDir, 'app-trace.jsonl'), `${vigilOnly}\n`, 'utf8');

    const merged = readRecentTraceEntries({ limit: 20 });
    expect(merged.map((entry) => entry.event)).toEqual([
      'legacy_hook_event',
      'shared_boot',
      'vigil_app_event',
    ]);

    // Explicit logDir reads only that directory
    const explicitOnly = readRecentTraceEntries({ logDir: vigilDir, limit: 20 });
    expect(explicitOnly.map((entry) => entry.event)).toEqual([
      'shared_boot',
      'vigil_app_event',
    ]);
  });

  it('creates and tightens ~/.vigil directory permissions to 0o700 via ensurePrivateVigilDir', () => {
    const root = makeTempDir();
    const vigilDir = join(root, '.vigil');

    ensurePrivateVigilDir(vigilDir);
    expect(existsSync(vigilDir)).toBe(true);
    expect(statSync(vigilDir).mode & 0o777).toBe(0o700);

    chmodSync(vigilDir, 0o755);
    expect(statSync(vigilDir).mode & 0o777).toBe(0o755);

    ensurePrivateVigilDir(vigilDir);
    expect(statSync(vigilDir).mode & 0o777).toBe(0o700);

    // Fail-safe when target path is blocked by an existing regular file
    const blockingFile = join(root, 'not-a-dir');
    writeFileSync(blockingFile, 'occupied', 'utf8');
    expect(() => ensurePrivateVigilDir(join(blockingFile, 'nested'))).not.toThrow();
  });
});
