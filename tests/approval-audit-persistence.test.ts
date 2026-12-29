import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  appendApprovalAuditRecordSync,
  defaultApprovalAuditPath,
  loadRecentApprovalAuditRecordsSync,
  sanitizeApprovalAuditRecordForDisk,
} from '../src/adapters/approval-audit/fs-approval-audit-store.js';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { InteractionBroker } from '../src/app/daemon/interaction-broker.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine, type ApprovalAuditRecord } from '../src/domain/index.js';
import type {
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
  TraceRecorderPort,
} from '../src/ports/index.js';

const TEMP_DIRS: string[] = [];
const CLEANUP: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
  for (const dir of TEMP_DIRS.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix = 'agentpulse-audit-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

function makeRecord(overrides: Partial<ApprovalAuditRecord> = {}): ApprovalAuditRecord {
  return {
    id: 'audit:req-1:1',
    ts: 1_735_000_000_000,
    requestId: 'req-1',
    sessionId: 'sess-1',
    agentType: 'claude_code',
    projectName: 'demo-repo',
    cwd: '/tmp/demo-repo',
    toolName: 'Bash',
    command: 'git push origin feature/audit',
    headline: '推送当前分支到远端',
    riskLevel: 'medium',
    outcome: 'allow',
    policyRuleLabel: '后台 git push',
    policyRuleSource: 'headless_git',
    diffFileCount: 3,
    hasPrePushWarning: true,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-1',
    kind: 'permission',
    agentType: 'claude_code',
    sessionId: 'sess-1',
    cwd: '/tmp/demo-repo',
    projectName: 'demo-repo',
    toolName: 'Bash',
    command: 'git push origin feature/audit',
    createdAt: 1_735_000_000_000,
    expiresAt: 1_735_000_060_000,
    policyRuleLabel: '后台 git push',
    policyRuleSource: 'headless_git',
    ...overrides,
  };
}

class NoopIngestion implements LiveIngestionPort {
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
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
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

class RecordingTrace implements TraceRecorderPort {
  readonly events: Array<{ readonly event: string; readonly data?: Readonly<Record<string, unknown>> }> = [];
  record(event: string, data?: Readonly<Record<string, unknown>>): void {
    this.events.push({ event, data });
  }
  async flush(): Promise<void> {}
}

describe('fs-approval-audit-store', () => {
  it('round-trips all audit fields and strips extra iso field', async () => {
    const homeDir = await makeTempDir();
    const record = makeRecord({
      matchedPattern: '^git push',
      ruleId: 'rule-123',
      reason: 'verified diff before pushing',
    });

    appendApprovalAuditRecordSync(record, { homeDir });
    const filePath = defaultApprovalAuditPath(homeDir);
    expect(existsSync(filePath)).toBe(true);
    const rawLine = JSON.parse(readFileSync(filePath, 'utf8').trim()) as Record<string, unknown>;
    expect(typeof rawLine['iso']).toBe('string');

    const loaded = loadRecentApprovalAuditRecordsSync({ homeDir }, 100);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual(record);
    expect('iso' in loaded[0]!).toBe(false);
  });

  it('redacts secrets and clips long command and reason fields', async () => {
    const homeDir = await makeTempDir();
    const fakeBearer = ['sk', 'ant', 'fakevalue123456789'].join('-');
    const fakeApiKey = ['sk', 'proj', 'fakevalueabcdefgh'].join('-');
    const fakeToken = ['dummy', 'token', 'value', '987'].join('_');
    const longCommand = `TOKEN=${fakeToken} echo ${'x'.repeat(2000)} && curl -H "Authorization: Bearer ${fakeBearer}" "https://api.example.com"`;
    const longReason = `secret API_KEY=${fakeApiKey} ${'r'.repeat(700)}`;

    const sanitized = sanitizeApprovalAuditRecordForDisk(
      makeRecord({ command: longCommand, reason: longReason }),
    );
    expect(sanitized.command).toContain('[REDACTED]');
    expect(sanitized.command).not.toContain(fakeToken);
    expect(sanitized.command!.length).toBeLessThanOrEqual(1600);
    expect(sanitized.command!.endsWith('…')).toBe(true);
    expect(sanitized.reason).toContain('[REDACTED]');
    expect(sanitized.reason).not.toContain(fakeApiKey);
    expect(sanitized.reason!.length).toBeLessThanOrEqual(500);
    expect(sanitized.reason!.endsWith('…')).toBe(true);

    const headerCommand = `curl -H "Authorization: Bearer ${fakeBearer}" "https://api.example.com"`;
    const sanitizedHeader = sanitizeApprovalAuditRecordForDisk(
      makeRecord({ command: headerCommand }),
    );
    expect(sanitizedHeader.command).toContain('[REDACTED]');
    expect(sanitizedHeader.command).not.toContain(fakeBearer);

    appendApprovalAuditRecordSync(
      makeRecord({ command: longCommand, reason: longReason }),
      { homeDir },
    );
    appendApprovalAuditRecordSync(
      makeRecord({ id: 'audit:hdr:1', command: headerCommand }),
      { homeDir },
    );
    const onDisk = readFileSync(defaultApprovalAuditPath(homeDir), 'utf8');
    expect(onDisk).not.toContain(fakeBearer);
    expect(onDisk).not.toContain(fakeToken);
    expect(onDisk).not.toContain(fakeApiKey);
  });

  it('tolerates malformed JSONL lines and invalid records', async () => {
    const homeDir = await makeTempDir();
    const filePath = defaultApprovalAuditPath(homeDir);
    mkdirSync(path.dirname(filePath), { recursive: true });
    const valid = makeRecord({ id: 'audit:ok:1', ts: 100 });
    writeFileSync(
      filePath,
      [
        '{not-json',
        JSON.stringify({ id: 'missing-fields' }),
        JSON.stringify({ ...makeRecord({ id: 'bad-risk' }), riskLevel: 'critical' }),
        JSON.stringify({ ...makeRecord({ id: 'bad-outcome' }), outcome: 'unknown_action' }),
        '',
        JSON.stringify({ ...valid, iso: new Date(valid.ts).toISOString() }),
      ].join('\n') + '\n',
      'utf8',
    );

    const loaded = loadRecentApprovalAuditRecordsSync({ homeDir }, 100);
    expect(loaded).toEqual([valid]);
  });

  it('rotates to .1.jsonl when exceeding maxFileBytes and reads across both files oldest-to-newest', async () => {
    const homeDir = await makeTempDir();
    const filePath = defaultApprovalAuditPath(homeDir);
    const rotatedPath = path.join(path.dirname(filePath), 'approval-audit.1.jsonl');

    for (let i = 1; i <= 6; i += 1) {
      appendApprovalAuditRecordSync(
        makeRecord({ id: `audit:rot:${i}`, ts: 1000 + i, requestId: `rot-${i}`, command: `echo ${i}` }),
        { homeDir, maxFileBytes: 420 },
      );
    }

    expect(existsSync(filePath)).toBe(true);
    expect(existsSync(rotatedPath)).toBe(true);

    const loaded = loadRecentApprovalAuditRecordsSync({ homeDir }, 100);
    expect(loaded.length).toBeGreaterThanOrEqual(2);
    expect(loaded[loaded.length - 1]?.id).toBe('audit:rot:6');
    for (let i = 1; i < loaded.length; i += 1) {
      expect(loaded[i]!.ts).toBeGreaterThanOrEqual(loaded[i - 1]!.ts);
    }
  });

  it('isolates default homeDir/filePath under VITEST', () => {
    expect(loadRecentApprovalAuditRecordsSync()).toEqual([]);
    expect(() => appendApprovalAuditRecordSync(makeRecord())).not.toThrow();
  });
});

describe('InteractionBroker audit persistence hooks', () => {
  it('hydrates initialAuditRecords, records new fields + diff metadata, invokes onAuditRecord, and survives restart', async () => {
    const homeDir = await makeTempDir();
    let nowMs = 1_735_000_000_000;
    const captured: ApprovalAuditRecord[] = [];

    const broker1 = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: () => undefined,
      now: () => nowMs,
      log: () => undefined,
      onAuditRecord: (record) => {
        captured.push(record);
        appendApprovalAuditRecordSync(record, { homeDir });
      },
    });

    const p1 = broker1.enqueue(makeRequest({ requestId: 'req-allow-1', createdAt: nowMs }));
    broker1.handleResponse({
      requestId: 'req-allow-1',
      action: 'allow',
      diffFileCount: 0,
      hasPrePushWarning: true,
    });
    await p1;

    nowMs += 100;
    const p2 = broker1.enqueue(
      makeRequest({
        requestId: 'req-deny-1',
        createdAt: nowMs,
        policyRuleLabel: '自定义拦截规则',
        policyRuleSource: 'command_guard',
      }),
    );
    broker1.handleResponse({
      requestId: 'req-deny-1',
      action: 'deny',
      reason: '先补测试',
      diffFileCount: 2,
      hasPrePushWarning: false,
    });
    await p2;

    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      requestId: 'req-allow-1',
      sessionId: 'sess-1',
      outcome: 'allow',
      policyRuleLabel: '后台 git push',
      policyRuleSource: 'headless_git',
      diffFileCount: 0,
      hasPrePushWarning: true,
    });
    expect(captured[1]).toMatchObject({
      requestId: 'req-deny-1',
      outcome: 'deny',
      policyRuleLabel: '自定义拦截规则',
      policyRuleSource: 'command_guard',
      reason: '先补测试',
      diffFileCount: 2,
      hasPrePushWarning: false,
    });

    // Simulate restart with throwing onAuditRecord to verify fail-open
    const hydrated = loadRecentApprovalAuditRecordsSync({ homeDir }, 100);
    const rePersisted: ApprovalAuditRecord[] = [];
    const broker2 = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: () => undefined,
      now: () => nowMs + 200,
      log: () => undefined,
      initialAuditRecords: hydrated,
      onAuditRecord: (record) => {
        rePersisted.push(record);
        throw new Error('disk full');
      },
    });

    // Hydrated records must NOT trigger onAuditRecord again
    expect(rePersisted).toHaveLength(0);
    const snapBefore = broker2.getApprovalAuditSnapshot();
    expect(snapBefore.records).toHaveLength(2);
    expect(snapBefore.records[0]?.requestId).toBe('req-deny-1');
    expect(snapBefore.records[1]?.requestId).toBe('req-allow-1');

    // Reusing requestId after restart gets a distinct seq (no id collision)
    nowMs += 300;
    const p3 = broker2.enqueue(makeRequest({ requestId: 'req-allow-1', createdAt: nowMs }));
    expect(() =>
      broker2.handleResponse({
        requestId: 'req-allow-1',
        action: 'allow',
      }),
    ).not.toThrow();
    await p3;

    const snapAfter = broker2.getApprovalAuditSnapshot();
    expect(snapAfter.records).toHaveLength(3);
    expect(new Set(snapAfter.records.map((r) => r.id)).size).toBe(3);
  });
});

describe('UnixSocketServer interaction_response normalization', () => {
  it('preserves valid diffFileCount/hasPrePushWarning and strips invalid values', async () => {
    const dir = await makeTempDir('agentpulse-ipc-');
    const socketPath = path.join(dir, 'pulse.sock');
    const received: InteractionResponse[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onInteractionResponse: (response) => {
        received.push(response);
      },
    });
    CLEANUP.push(() => server.stop());

    const client = new UnixSocketClient({ socketPath, autoSubscribe: false, reconnect: false });
    CLEANUP.push(() => client.close());
    await client.connect();

    client.send({
      type: 'interaction_response',
      response: {
        requestId: 'r-valid',
        action: 'allow',
        diffFileCount: 3.9,
        hasPrePushWarning: true,
      },
    } as never);
    client.send({
      type: 'interaction_response',
      response: {
        requestId: 'r-zero',
        action: 'deny',
        diffFileCount: 0,
        hasPrePushWarning: false,
      },
    } as never);
    client.send({
      type: 'interaction_response',
      response: {
        requestId: 'r-invalid',
        action: 'allow',
        diffFileCount: -2,
        hasPrePushWarning: 'yes',
      },
    } as never);
    client.send({
      type: 'interaction_response',
      response: {
        requestId: 'r-nan',
        action: 'allow',
        diffFileCount: Number.NaN,
      },
    } as never);

    await waitFor(() => received.length === 4, 'received 4 interaction responses');

    expect(received[0]).toMatchObject({
      requestId: 'r-valid',
      action: 'allow',
      diffFileCount: 3,
      hasPrePushWarning: true,
    });
    expect(received[1]).toMatchObject({
      requestId: 'r-zero',
      action: 'deny',
      diffFileCount: 0,
      hasPrePushWarning: false,
    });
    expect('diffFileCount' in received[2]!).toBe(false);
    expect('hasPrePushWarning' in received[2]!).toBe(false);
    expect('diffFileCount' in received[3]!).toBe(false);
  });
});

describe('LiveDaemon approval audit ledger and trace integration', () => {
  it('persists approval-audit.jsonl, records sanitized approval_decision trace, and reloads across restart', async () => {
    const dir = await makeTempDir('agentpulse-daemon-');
    const homeDir = path.join(dir, 'home');
    const socketPath = path.join(dir, 'pulse.sock');
    const trace = new RecordingTrace();

    const server1 = new UnixSocketServer({ socketPath });
    const daemon1 = new LiveDaemon({
      homeDir,
      ingestion: new NoopIngestion(),
      ipc: server1,
      diagnoser: new NoopDiagnoser(),
      traceRecorder: trace,
      createEngine: () => new SessionEngine(),
      onLog: () => undefined,
    });
    await daemon1.start();
    CLEANUP.push(() => daemon1.stop());

    const ui = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
    const uiMessages: IpcServerMessage[] = [];
    ui.onMessage((m) => uiMessages.push(m));
    CLEANUP.push(() => ui.close());
    await ui.connect();
    await waitFor(() => uiMessages.find((m) => m.type === 'snapshot'), 'UI snapshot');

    const hookSocket = createConnection(socketPath);
    CLEANUP.push(() => {
      if (!hookSocket.destroyed) hookSocket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      hookSocket.once('connect', resolve);
      hookSocket.once('error', reject);
    });
    const fakeToken = ['dummy', 'secret', 'token', '999'].join('_');
    const secretCommand = `git push origin main && TOKEN=${fakeToken} && echo ${'a'.repeat(500)}`;
    hookSocket.write(
      `${JSON.stringify({
        type: 'interaction_request',
        request: makeRequest({
          requestId: 'req-live-1',
          command: secretCommand,
          createdAt: Date.now(),
          expiresAt: Date.now() + 30_000,
        }),
      })}\n`,
    );

    await waitFor(
      () => uiMessages.find((m) => m.type === 'interaction_prompt'),
      'interaction_prompt',
    );

    ui.send({
      type: 'interaction_response',
      response: {
        requestId: 'req-live-1',
        action: 'allow',
        diffFileCount: 0,
        hasPrePushWarning: true,
      },
    } as never);

    await waitFor(
      () => existsSync(defaultApprovalAuditPath(homeDir)),
      'approval-audit.jsonl created',
    );

    const diskRecords = loadRecentApprovalAuditRecordsSync({ homeDir }, 100);
    expect(diskRecords).toHaveLength(1);
    expect(diskRecords[0]).toMatchObject({
      requestId: 'req-live-1',
      outcome: 'allow',
      policyRuleLabel: '后台 git push',
      policyRuleSource: 'headless_git',
      diffFileCount: 0,
      hasPrePushWarning: true,
    });
    expect(diskRecords[0]?.command).toContain('[REDACTED]');
    expect(diskRecords[0]?.command).not.toContain(fakeToken);

    const decisionTrace = trace.events.find((e) => e.event === 'approval_decision');
    expect(decisionTrace).toBeDefined();
    expect(decisionTrace?.data).toMatchObject({
      requestId: 'req-live-1',
      outcome: 'allow',
      policyRuleLabel: '后台 git push',
      policyRuleSource: 'headless_git',
      diffFileCount: 0,
      hasPrePushWarning: true,
    });
    const commandPreview = decisionTrace?.data?.['commandPreview'] as string;
    expect(commandPreview).toContain('[REDACTED]');
    expect(commandPreview).not.toContain(fakeToken);
    expect(commandPreview.length).toBeLessThanOrEqual(400);
    expect(commandPreview.endsWith('…')).toBe(true);

    // Restart against same homeDir and confirm audit ledger is hydrated
    await daemon1.stop();
    const socketPath2 = path.join(dir, 'pulse-2.sock');
    const server2 = new UnixSocketServer({ socketPath: socketPath2 });
    const daemon2 = new LiveDaemon({
      homeDir,
      ingestion: new NoopIngestion(),
      ipc: server2,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      onLog: () => undefined,
    });
    await daemon2.start();
    CLEANUP.push(() => daemon2.stop());

    const reloadedAudit = daemon2.buildApprovalAuditSnapshot();
    expect(reloadedAudit.records.some((r) => r.requestId === 'req-live-1')).toBe(true);
  });
});
