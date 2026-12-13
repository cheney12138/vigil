import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { main } from '../../src/app/cli.js';
import {
  runGoldenExportCommand,
  runImmuneAuditCommand,
  runImmuneTraceCommand,
} from '../../src/app/immune-cli.js';
import type { ImmuneAuditSummarySnapshot, ImmuneTraceRecord } from '../../src/domain/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-immune-cli-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createBufferWriter() {
  let content = '';
  return {
    writer: {
      write(chunk: string) {
        content += chunk;
      },
    },
    read: () => content,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('immune-cli', () => {
  it('runs immune-audit in table and --json modes with --since-days filtering', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_500_000_000;

    const recentWaste: ImmuneTraceRecord = {
      traceId: 'it_cli_recent_1',
      timestamp: nowMs - 2 * 86_400_000,
      sessionId: 'sess-1',
      agent: 'pi',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'loop detected',
        commandNormalized: 'npm test',
        errorFingerprint: 'assertion failed',
      },
      counterfactual: {
        status: 'confirmed_waste',
        evaluatedAt: nowMs - 2 * 86_400_000 + 5000,
        extraFailureSteps: 2,
        extraWastedMs: 4200,
      },
      userFeedback: 'helpful',
    };

    const oldFp: ImmuneTraceRecord = {
      traceId: 'it_cli_old_1',
      timestamp: nowMs - 20 * 86_400_000,
      sessionId: 'sess-old',
      agent: 'codex',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'old unverified stop',
      },
      counterfactual: { status: 'inconclusive' },
      userFeedback: 'false_positive',
    };

    store.record(recentWaste);
    store.record(oldFp);

    const tableOut = createBufferWriter();
    const codeTable = runImmuneAuditCommand({
      dbPath,
      nowMs,
      stdout: tableOut.writer,
    });
    expect(codeTable).toBe(0);
    const tableText = tableOut.read();
    expect(tableText).toContain('Rule');
    expect(tableText).toContain('Precision');
    expect(tableText).toContain('EstSaved');
    expect(tableText).toContain('shadow_loop_breaker');
    expect(tableText).toContain('shadow_unverified_stop');
    expect(tableText).toContain('4.2s');

    const jsonOut = createBufferWriter();
    const codeJson = runImmuneAuditCommand({
      dbPath,
      sinceDays: 7,
      json: true,
      nowMs,
      stdout: jsonOut.writer,
    });
    expect(codeJson).toBe(0);
    const parsed = JSON.parse(jsonOut.read()) as ImmuneAuditSummarySnapshot;
    expect(parsed.totalTraces).toBe(1);
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.rules[0]?.ruleId).toBe('shadow_loop_breaker');
    expect(parsed.rules[0]?.confirmedWaste).toBe(1);
  });

  it('runs immune-trace for hit and miss cases', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });

    store.record({
      traceId: 'it_trace_detail_1',
      timestamp: 1_736_500_000_000,
      sessionId: 'sess-detail',
      waveId: 'wave-9',
      agent: 'antigravity',
      projectKey: '/Users/secretuser/work/repo',
      ruleId: 'shadow_evidence_tamper',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['fact-10', 'fact-11'],
        summary: '检测到 git commit --no-verify',
        commandNormalized: 'git commit --no-verify -m wip',
        affectedFiles: ['src/foo.ts'],
        metrics: { tamperKind: 'git_no_verify' },
        thresholds: { strict: true },
      },
      counterfactual: {
        status: 'confirmed_waste',
        evaluatedAt: 1_736_500_010_000,
        extraFailureSteps: 1,
        extraWastedMs: 3000,
        note: '用户打回',
      },
      userFeedback: 'helpful',
      feedbackNote: 'good catch',
      feedbackAt: 1_736_500_020_000,
    });

    const out = createBufferWriter();
    const err = createBufferWriter();
    expect(
      runImmuneTraceCommand({
        traceId: 'it_trace_detail_1',
        dbPath,
        stdout: out.writer,
        stderr: err.writer,
      }),
    ).toBe(0);

    const detailText = out.read();
    expect(detailText).toContain('it_trace_detail_1');
    expect(detailText).toContain('shadow_evidence_tamper');
    expect(detailText).toContain('git commit --no-verify -m wip');
    expect(detailText).toContain('fact-10, fact-11');
    expect(detailText).toContain('confirmed_waste');
    expect(detailText).toContain('good catch');

    const missOut = createBufferWriter();
    const missErr = createBufferWriter();
    expect(
      runImmuneTraceCommand({
        traceId: 'it_does_not_exist',
        dbPath,
        stdout: missOut.writer,
        stderr: missErr.writer,
      }),
    ).toBe(1);
    expect(missErr.read()).toContain('it_does_not_exist');
  });

  it('exports sanitized golden snippet without leaking home paths or API keys', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const baseTs = 1_736_500_000_000;

    store.record({
      traceId: 'it_golden_secret_1',
      timestamp: baseTs + 2000,
      sessionId: 'sess-secret',
      agent: 'pi',
      projectKey: '/Users/alice/private-repo',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f-err-1'],
        summary: 'Failed at /Users/alice/private-repo/src/auth.ts with sk-proj-abc1234567890xyz',
        commandNormalized: 'npm test',
        errorFingerprint: 'auth failed token sk-ant-secretkey123456789',
        affectedFiles: ['/Users/alice/private-repo/src/auth.ts'],
      },
      counterfactual: { status: 'confirmed_waste', extraFailureSteps: 2, extraWastedMs: 4000 },
      userFeedback: 'helpful',
    });

    // 1. Export without sessionFile (synthetic evidence facts)
    const synthOut = createBufferWriter();
    const synthErr = createBufferWriter();
    const code1 = await runGoldenExportCommand({
      traceId: 'it_golden_secret_1',
      dbPath,
      caseId: 'golden-secret-check',
      stdout: synthOut.writer,
      stderr: synthErr.writer,
    });
    expect(code1).toBe(0);
    const snippet1 = synthOut.read();
    expect(snippet1).toContain("id: 'golden-secret-check'");
    expect(snippet1).toContain("category: 'error_loop'");
    expect(snippet1).toContain('/workspace/private-repo');
    expect(snippet1).toContain('<REDACTED_KEY>');
    expect(snippet1).not.toContain('/Users/alice');
    expect(snippet1).not.toContain('sk-proj-abc1234567890xyz');
    expect(snippet1).not.toContain('sk-ant-secretkey123456789');

    // 2. Export with FactEvent JSONL --session-file
    const sessionFile = join(dir, 'facts.jsonl');
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          id: 'f-meta',
          parentId: null,
          ts: baseTs,
          kind: 'session_meta',
          sessionId: 'sess-secret',
          cwd: '/Users/alice/private-repo',
          agentType: 'pi',
        }),
        JSON.stringify({
          id: 'f-err-1',
          parentId: 'f-meta',
          ts: baseTs + 1500,
          kind: 'action_finished',
          callId: 'c1',
          tool: 'bash',
          isError: true,
          errorSummary: 'Bearer secretTokenValue123456 at /Users/alice/private-repo/src/auth.ts',
        }),
      ].join('\n'),
      'utf8',
    );

    const fileOut = createBufferWriter();
    const code2 = await runGoldenExportCommand({
      traceId: 'it_golden_secret_1',
      dbPath,
      sessionFile,
      stdout: fileOut.writer,
    });
    expect(code2).toBe(0);
    const snippet2 = fileOut.read();
    expect(snippet2).toContain('/workspace/private-repo/src/auth.ts');
    expect(snippet2).toContain('Bearer <REDACTED_TOKEN>');
    expect(snippet2).not.toContain('/Users/alice');
    expect(snippet2).not.toContain('secretTokenValue123456');

    // 2b. Export with Pi JSONL --session-file via ingestFromSource
    const piSessionFile = join(dir, 'pi-session.jsonl');
    writeFileSync(
      piSessionFile,
      [
        JSON.stringify({
          type: 'session',
          id: 'sess-secret',
          timestamp: new Date(baseTs).toISOString(),
          cwd: '/Users/alice/private-repo',
        }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: new Date(baseTs + 500).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'run test with sk-proj-hiddenkey1234567890' }],
          },
        }),
      ].join('\n'),
      'utf8',
    );
    const piOut = createBufferWriter();
    const code2b = await runGoldenExportCommand({
      traceId: 'it_golden_secret_1',
      dbPath,
      sessionFile: piSessionFile,
      stdout: piOut.writer,
    });
    expect(code2b).toBe(0);
    const piSnippet = piOut.read();
    expect(piSnippet).toContain('/workspace/private-repo');
    expect(piSnippet).toContain('<REDACTED_KEY>');
    expect(piSnippet).not.toContain('/Users/alice');
    expect(piSnippet).not.toContain('sk-proj-hiddenkey1234567890');

    // 3. CLI main() wiring smoke check
    const cliCode = await main(['immune-audit', '--db', dbPath, '--json']);
    expect(cliCode).toBe(0);
    const cliTraceCode = await main(['immune-trace', 'it_golden_secret_1', '--db', dbPath, '--json']);
    expect(cliTraceCode).toBe(0);
    const cliGoldenCode = await main(['golden', 'export', 'it_golden_secret_1', '--db', dbPath]);
    expect(cliGoldenCode).toBe(0);
  });
});
