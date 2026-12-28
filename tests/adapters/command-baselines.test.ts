import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COMMAND_BASELINE_TOOL_NAMES,
  SqliteCommandBaselinesAdapter,
} from '../../src/adapters/smartflow/command-baselines.js';
import * as commandSlo from '../../src/domain/command-slo.js';
import { extractCommandKey } from '../../src/domain/command-slo.js';

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-cmd-baselines-'));
  tempDirs.push(dir);
  return join(dir, 'trace.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SqliteCommandBaselinesAdapter', () => {
  it('exports all supported case-insensitive shell tool names', () => {
    expect(COMMAND_BASELINE_TOOL_NAMES).toEqual([
      'bash',
      'run_command',
      'run_shell_command',
      'shell',
      'exec_command',
      'shell_command',
      'terminal',
      'run_terminal_command',
    ]);
  });

  it('loads command duration baselines across all shell tool names case-insensitively', () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE tool_invocations (
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);

      const nowMs = Date.now();
      const insert = db.prepare(
        'INSERT INTO tool_invocations (tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?)',
      );

      const cases: Array<{ readonly toolName: string; readonly command: string; readonly durations: readonly number[] }> = [
        { toolName: 'exec_command', command: 'cargo test --workspace', durations: [1000, 1200, 1400, 1600, 2000] },
        { toolName: 'shell_command', command: 'pytest -q tests/unit', durations: [500, 600, 700, 800, 900] },
        { toolName: 'Bash', command: 'npm run typecheck', durations: [2000, 2200, 2400, 2600, 3000] },
        { toolName: 'Terminal', command: 'go test ./...', durations: [300, 400, 500, 600, 700] },
        { toolName: 'RUN_TERMINAL_COMMAND', command: 'swift test', durations: [4000, 4200, 4400, 4600, 5000] },
        { toolName: 'read_file', command: 'cat package.json', durations: [10, 20, 30, 40, 50] },
      ];

      for (const entry of cases) {
        for (const duration of entry.durations) {
          insert.run(entry.toolName, null, entry.command, duration, nowMs);
        }
      }
    } finally {
      db.close();
    }

    const adapter = new SqliteCommandBaselinesAdapter({ dbPath, lookbackDays: 30 });
    const baselines = adapter.loadBaselines();

    expect(baselines.get(extractCommandKey('cargo test --workspace'))).toEqual({
      sampleCount: 5,
      p50Ms: 1400,
      p95Ms: 1920,
      maxMs: 2000,
      dispersionRatio: 1920 / 1400,
      isReliableForDisplay: false,
    });
    expect(baselines.get(extractCommandKey('pytest -q tests/unit'))).toEqual({
      sampleCount: 5,
      p50Ms: 700,
      p95Ms: 880,
      maxMs: 900,
      dispersionRatio: 880 / 700,
      isReliableForDisplay: false,
    });
    expect(baselines.get(extractCommandKey('npm run typecheck'))).toEqual({
      sampleCount: 5,
      p50Ms: 2400,
      p95Ms: 2920,
      maxMs: 3000,
      dispersionRatio: 2920 / 2400,
      isReliableForDisplay: false,
    });
    expect(baselines.get(extractCommandKey('go test ./...'))).toEqual({
      sampleCount: 5,
      p50Ms: 500,
      p95Ms: 680,
      maxMs: 700,
      dispersionRatio: 680 / 500,
      isReliableForDisplay: false,
    });
    expect(baselines.get(extractCommandKey('swift test'))).toEqual({
      sampleCount: 5,
      p50Ms: 4400,
      p95Ms: 4920,
      maxMs: 5000,
      dispersionRatio: 4920 / 4400,
      isReliableForDisplay: false,
    });
    expect(baselines.has(extractCommandKey('cat package.json'))).toBe(false);
  });

  it('filters out dirty comment/syntax/heredoc-body keys while preserving valid commands preceded by comments or heredoc', () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE tool_invocations (
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);

      const nowMs = Date.now();
      const insert = db.prepare(
        'INSERT INTO tool_invocations (tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?)',
      );

      const dirtyCommands = [
        '# comment only',
        'import json',
        'for x in items:',
        '12345',
      ];
      for (const cmd of dirtyCommands) {
        for (let i = 0; i < 6; i += 1) {
          insert.run('bash', null, cmd, 100 + i * 10, nowMs);
        }
      }

      for (let i = 0; i < 5; i += 1) {
        insert.run('bash', null, '# run unit tests\npytest -q tests/', 800 + i * 100, nowMs);
        insert.run(
          'bash',
          null,
          "python3 - << 'EOF'\nimport json\nprint(1)\nEOF",
          1500 + i * 100,
          nowMs,
        );
      }
    } finally {
      db.close();
    }

    const adapter = new SqliteCommandBaselinesAdapter({ dbPath, lookbackDays: 30 });
    const baselines = adapter.loadBaselines();

    expect(baselines.has('#')).toBe(false);
    expect(baselines.has('import')).toBe(false);
    expect(baselines.has('for')).toBe(false);
    expect(baselines.has('12345')).toBe(false);
    expect(baselines.has('shell')).toBe(false);
    expect(baselines.get('pytest')).toEqual({
      sampleCount: 5,
      p50Ms: 1000,
      p95Ms: 1180,
      maxMs: 1200,
      dispersionRatio: 1180 / 1000,
      isReliableForDisplay: false,
    });
    expect(baselines.get('python3:heredoc')).toEqual({
      sampleCount: 5,
      p50Ms: 1700,
      p95Ms: 1880,
      maxMs: 1900,
      dispersionRatio: 1880 / 1700,
      isReliableForDisplay: false,
    });
    expect(baselines.has('python3')).toBe(false);
  });

  it('优先读取 raw_command（上限 1024），同时聚合 script:fedo_prepare.py 与 python3:script 族桶，并隔离 python3 -c 内联', () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE tool_invocations (
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);

      const nowMs = Date.now();
      const insert = db.prepare(
        'INSERT INTO tool_invocations (tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?)',
      );

      // raw_command 优先于 cmd_skeleton，且 >160 字符的长命令不再被截断丢弃脚本名
      const longPrefix = `cd /Users/dev/${'a'.repeat(180)} && `;
      for (let i = 0; i < 8; i += 1) {
        insert.run(
          'bash',
          'cd <PATH> && python3 <PATH:.py>',
          `${longPrefix}python3 scripts/fedo_prepare.py --step ${i}`,
          10_000 + i * 1_000,
          nowMs,
        );
      }

      // 另一个同族脚本与 python3 -c 内联命令
      for (let i = 0; i < 5; i += 1) {
        insert.run(
          'bash',
          'python3 <PATH:.py>',
          'python3 scripts/other_job.py',
          4_000 + i * 500,
          nowMs,
        );
        insert.run(
          'bash',
          'python3 -c <STR>',
          "python3 -c 'print(123)'",
          100 + i * 20,
          nowMs,
        );
      }

      // 仅有 cmd_skeleton 的历史行仍可兼容写入 python3:script 族桶
      for (let i = 0; i < 5; i += 1) {
        insert.run('bash', 'python3 <PATH:.py>', null, 6_000 + i * 200, nowMs);
      }
    } finally {
      db.close();
    }

    const adapter = new SqliteCommandBaselinesAdapter({ dbPath, lookbackDays: 30 });
    const baselines = adapter.loadBaselines();

    expect(baselines.get('script:fedo_prepare.py')?.sampleCount).toBe(8);
    expect(baselines.get('script:other_job.py')?.sampleCount).toBe(5);
    expect(baselines.get('python3:inline')?.sampleCount).toBe(5);
    // familyKey 聚合桶已废弃：cmd_skeleton 行仅计入其自身 primaryKey (python3:script)，不混入具名脚本
    expect(baselines.get('python3:script')?.sampleCount).toBe(5);
    expect(baselines.has('python3')).toBe(false);
  });

  it('caps retained duration samples per command key to the latest 500 rows', () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE tool_invocations (
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);

      const nowMs = Date.now();
      const insert = db.prepare(
        'INSERT INTO tool_invocations (tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?)',
      );
      // 100 older rows (5000ms) + 500 newer rows (1000ms) -> latest 500 should all be 1000ms
      for (let i = 0; i < 100; i += 1) {
        insert.run('bash', null, 'cargo check', 5000, nowMs - 10_000 + i);
      }
      for (let i = 0; i < 500; i += 1) {
        insert.run('bash', null, 'cargo check', 1000, nowMs - 1_000 + i);
      }
    } finally {
      db.close();
    }

    const adapter = new SqliteCommandBaselinesAdapter({ dbPath, lookbackDays: 30 });
    const baselines = adapter.loadBaselines();
    expect(baselines.get(extractCommandKey('cargo check'))).toEqual({
      sampleCount: 600,
      p50Ms: 1000,
      p95Ms: 1000,
      maxMs: 1000,
      dispersionRatio: 1,
      isReliableForDisplay: true,
    });
  });

  it('defaults row scan limit to 8000 and memoizes command classification per raw command', () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE tool_invocations (
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);
      const nowMs = Date.now();
      const insert = db.prepare(
        'INSERT INTO tool_invocations (tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?)',
      );
      db.exec('BEGIN');
      for (let i = 0; i < 8_005; i += 1) {
        insert.run('bash', null, 'git status', 120, nowMs - 10_000 + i);
      }
      for (let i = 0; i < 5; i += 1) {
        insert.run('bash', null, 'npm run typecheck', 1500, nowMs + 100 + i);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const spy = vi.spyOn(commandSlo, 'extractCommandBaselineKeys');
    try {
      const adapter = new SqliteCommandBaselinesAdapter({ dbPath, lookbackDays: 60 });
      const baselines = adapter.loadBaselines();

      expect(baselines.get('git status')?.sampleCount).toBe(7_995);
      expect(baselines.get('npm run typecheck')?.sampleCount).toBe(5);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('scopes baselines by session cwd and project_key when sessions table exists, emits reliability stats, and omits familyKey buckets', () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          cwd TEXT,
          project_key TEXT
        );
        CREATE TABLE tool_invocations (
          session_id TEXT,
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);
      const insertSession = db.prepare(
        'INSERT INTO sessions (session_id, cwd, project_key) VALUES (?, ?, ?)',
      );
      insertSession.run('s-alpha', '/Users/dev/AlphaApp/', 'AlphaApp');
      insertSession.run('s-beta', '/Users/dev/BetaApp', 'BetaApp');

      const nowMs = Date.now();
      const insertInv = db.prepare(
        'INSERT INTO tool_invocations (session_id, tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
      );
      // 12 tight samples for AlphaApp (reliable)
      for (let i = 0; i < 12; i += 1) {
        insertInv.run('s-alpha', 'bash', null, 'python3 scripts/check.py', 2_000 + i * 50, nowMs + i);
      }
      // 12 high-dispersion samples for BetaApp (unreliable for display)
      for (let i = 0; i < 10; i += 1) {
        insertInv.run('s-beta', 'bash', null, 'python3 scripts/check.py', 1_000, nowMs + i);
      }
      insertInv.run('s-beta', 'bash', null, 'python3 scripts/check.py', 25_000, nowMs + 100);
      insertInv.run('s-beta', 'bash', null, 'python3 scripts/check.py', 60_000, nowMs + 101);
    } finally {
      db.close();
    }

    const adapter = new SqliteCommandBaselinesAdapter({ dbPath, lookbackDays: 30 });
    const baselines = adapter.loadBaselines();

    // Scoped by normalized cwd & project_key
    expect(baselines.get('/Users/dev/AlphaApp::script:check.py')).toMatchObject({
      sampleCount: 12,
      isReliableForDisplay: true,
    });
    expect(baselines.get('alphaapp::script:check.py')).toMatchObject({
      sampleCount: 12,
      isReliableForDisplay: true,
    });
    expect(baselines.get('/Users/dev/BetaApp::script:check.py')).toMatchObject({
      sampleCount: 12,
      maxMs: 60_000,
      isReliableForDisplay: false,
    });
    expect(baselines.get('betaapp::script:check.py')?.dispersionRatio).toBeGreaterThan(3.5);

    // Unprefixed global key still available for inspection, but familyKey bucket is NEVER emitted
    expect(baselines.get('script:check.py')?.sampleCount).toBe(24);
    expect(baselines.has('python3:script')).toBe(false);
    expect(baselines.has('alphaapp::python3:script')).toBe(false);
  });
});
