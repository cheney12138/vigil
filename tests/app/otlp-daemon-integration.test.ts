import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type { FactEvent, L2DiagnosisRequest, SemanticAnnotation } from '../../src/domain/types.js';
import type {
  IpcClientMessage,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  OtlpReceiverConfigPatch,
  OtlpReceiverPort,
  OtlpReceiverStatus,
  OtlpToolId,
  OtlpToolIntegrationPort,
  OtlpToolIntegrationStatus,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const BASE_TS = 1_760_000_000_000;

class ControlledIngestion implements LiveIngestionPort {
  private onBatch?: (batch: LiveFactsBatch) => void;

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

class MockOtlpReceiver implements OtlpReceiverPort {
  private onBatch?: (batch: LiveFactsBatch) => void;
  private status: OtlpReceiverStatus;
  public readonly startSpy = vi.fn<() => void>();
  public readonly stopSpy = vi.fn<() => void>();
  public readonly reconfigureSpy = vi.fn<(patch: OtlpReceiverConfigPatch) => void>();
  public readonly recordDeduplicatedBatchSpy = vi.fn<() => void>();

  constructor(initial?: Partial<OtlpReceiverStatus>) {
    const port = initial?.port ?? 12138;
    const host = initial?.host ?? '127.0.0.1';
    this.status = {
      enabled: initial?.enabled ?? true,
      state: initial?.state ?? 'listening',
      host,
      port,
      boundPort: initial?.boundPort ?? port,
      endpoint: initial?.endpoint ?? `http://${host}:${port}/v1/logs`,
      protocols: initial?.protocols ?? ['http/json', 'http/protobuf'],
      acceptedRequests: initial?.acceptedRequests ?? 0,
      processedEvents: initial?.processedEvents ?? 0,
      deduplicatedBatches: initial?.deduplicatedBatches ?? 0,
      activeAgents: initial?.activeAgents ?? [],
      ...(initial?.lastEventAt === undefined ? {} : { lastEventAt: initial.lastEventAt }),
      ...(initial?.errorMessage === undefined ? {} : { errorMessage: initial.errorMessage }),
    };
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
    this.startSpy();
  }

  async stop(): Promise<void> {
    this.onBatch = undefined;
    this.stopSpy();
  }

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }

  getStatus(): OtlpReceiverStatus {
    return this.status;
  }

  async reconfigure(patch: OtlpReceiverConfigPatch): Promise<OtlpReceiverStatus> {
    this.reconfigureSpy(patch);
    const enabled = patch.enabled ?? this.status.enabled;
    const port = patch.port ?? this.status.port;
    this.status = {
      ...this.status,
      enabled,
      port,
      state: enabled ? 'listening' : 'disabled',
      ...(enabled ? { boundPort: port } : {}),
      endpoint: `http://${this.status.host}:${port}/v1/logs`,
    };
    return this.status;
  }

  recordDeduplicatedBatch(): void {
    this.recordDeduplicatedBatchSpy();
    this.status = {
      ...this.status,
      deduplicatedBatches: this.status.deduplicatedBatches + 1,
    };
  }
}

class MockOtlpToolIntegrations implements OtlpToolIntegrationPort {
  private readonly installedEndpoints = new Map<OtlpToolId, string>();
  public readonly installSpy = vi.fn<(toolId: OtlpToolId, endpoint: string) => void>();
  public readonly uninstallSpy = vi.fn<(toolId: OtlpToolId, endpoint: string) => void>();
  public readonly syncSpy = vi.fn<(newEndpoint: string) => void>();

  inspectAll(currentEndpoint: string): readonly OtlpToolIntegrationStatus[] {
    const tools: readonly { toolId: OtlpToolId; displayName: string }[] = [
      { toolId: 'opencode', displayName: 'OpenCode' },
      { toolId: 'qwen-code', displayName: 'Qwen Code' },
    ];
    return tools.map(({ toolId, displayName }) => {
      const configuredEndpoint = this.installedEndpoints.get(toolId);
      const installed = configuredEndpoint !== undefined;
      return {
        toolId,
        displayName,
        detectedOnDisk: true,
        installed,
        mechanism: 'config_file',
        configPath: `/tmp/fake-${toolId}.json`,
        ...(configuredEndpoint === undefined ? {} : { configuredEndpoint }),
        ...(installed && configuredEndpoint !== currentEndpoint ? { needsPortSync: true } : {}),
      };
    });
  }

  async install(
    toolId: OtlpToolId,
    endpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]> {
    this.installSpy(toolId, endpoint);
    this.installedEndpoints.set(toolId, endpoint);
    return this.inspectAll(endpoint);
  }

  async uninstall(
    toolId: OtlpToolId,
    currentEndpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]> {
    this.uninstallSpy(toolId, currentEndpoint);
    this.installedEndpoints.delete(toolId);
    return this.inspectAll(currentEndpoint);
  }

  async syncInstalledEndpoints(
    newEndpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]> {
    this.syncSpy(newEndpoint);
    for (const toolId of this.installedEndpoints.keys()) {
      this.installedEndpoints.set(toolId, newEndpoint);
    }
    return this.inspectAll(newEndpoint);
  }
}

class MemoryIpcServer implements IpcServerPort {
  readonly socketPath = '/tmp/memory-otlp.sock';
  readonly broadcasts: IpcServerMessage[] = [];
  handlers?: IpcServerHandlers;

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }

  broadcast(message: IpcServerMessage): void {
    this.broadcasts.push(message);
  }

  async stop(): Promise<void> {
    this.handlers = undefined;
  }
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop-test';

  async diagnose(_request: L2DiagnosisRequest): Promise<SemanticAnnotation | null> {
    return null;
  }
}

function makePromptAndToolFacts(
  sessionId: string,
  agentType: string,
  cwd: string,
  idPrefix: string,
  tsOffset = 0,
): readonly FactEvent[] {
  const ts = BASE_TS + tsOffset;
  return [
    {
      id: `${idPrefix}-meta`,
      parentId: null,
      ts,
      kind: 'session_meta',
      sessionId,
      cwd,
      agentType,
    },
    {
      id: `${idPrefix}-prompt`,
      parentId: `${idPrefix}-meta`,
      ts: ts + 100,
      kind: 'user_prompt',
      text: `Run task for ${agentType}`,
    },
    {
      id: `${idPrefix}-start`,
      parentId: `${idPrefix}-prompt`,
      ts: ts + 200,
      kind: 'action_started',
      callId: `${idPrefix}-call-1`,
      tool: 'read_file',
      category: 'inspect',
      targetPath: 'src/index.ts',
    },
    {
      id: `${idPrefix}-end`,
      parentId: `${idPrefix}-start`,
      ts: ts + 350,
      kind: 'action_finished',
      callId: `${idPrefix}-call-1`,
      tool: 'read_file',
      isError: false,
      durationMs: 150,
    },
  ];
}

function sendIpcAndCollect(
  socketPath: string,
  messages: readonly (IpcClientMessage | Record<string, unknown>)[],
  isDone: (received: readonly IpcServerMessage[]) => boolean,
  timeoutMs = 3_000,
): Promise<IpcServerMessage[]> {
  return new Promise<IpcServerMessage[]>((resolve, reject) => {
    const received: IpcServerMessage[] = [];
    let buffer = '';
    let settled = false;
    const socket = createConnection(socketPath);

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err !== undefined) {
        reject(err);
      } else {
        resolve(received);
      }
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `IPC timeout after ${timeoutMs}ms; received=${JSON.stringify(received.map((m) => m.type))}`,
        ),
      );
    }, timeoutMs);

    socket.once('error', (error) => finish(error));
    socket.once('connect', () => {
      for (const msg of messages) {
        socket.write(`${JSON.stringify(msg)}\n`);
      }
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          received.push(JSON.parse(line) as IpcServerMessage);
          if (isDone(received)) {
            finish();
            return;
          }
        }
        newlineIdx = buffer.indexOf('\n');
      }
    });
  });
}

describe('OTLP receiver daemon & IPC integration (M9.1)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function createIsolatedDirs(): { homeDir: string; vigilRoot: string } {
    const homeDir = mkdtempSync(join(tmpdir(), 'vigil-otlp-test-'));
    const vigilRoot = join(homeDir, '.vigil');
    mkdirSync(vigilRoot, { recursive: true });
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
    });
    return { homeDir, vigilRoot };
  }

  it('a) projects unknown OTLP agents (real cwd and empty cwd) into sessions, workspaces, liveState, and turns', async () => {
    const { homeDir, vigilRoot } = createIsolatedDirs();
    const ingestion = new ControlledIngestion();
    const otlpReceiver = new MockOtlpReceiver();
    const ipc = new MemoryIpcServer();
    let nowMs = BASE_TS + 1_000;

    const daemon = new LiveDaemon({
      ingestion,
      otlpReceiver,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      now: () => nowMs,
      broadcastDebounceMs: 0,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    expect(otlpReceiver.startSpy).toHaveBeenCalledTimes(1);

    // Case 1: unknown OTLP agent with a real workspace cwd (currently executing a tool)
    otlpReceiver.emit({
      sessionId: 'sess-1',
      agentType: 'gemini-cli',
      cwd: '/tmp/workspace/alpha-app',
      sourcePath: 'otlp://gemini-cli/sess-1',
      ingestSource: 'otlp',
      events: [
        {
          id: 'g1-meta',
          parentId: null,
          ts: BASE_TS,
          kind: 'session_meta',
          sessionId: 'sess-1',
          cwd: '/tmp/workspace/alpha-app',
          agentType: 'gemini-cli',
        },
        {
          id: 'g1-prompt',
          parentId: 'g1-meta',
          ts: BASE_TS + 100,
          kind: 'user_prompt',
          text: 'Inspect auth handler',
        },
        {
          id: 'g1-start',
          parentId: 'g1-prompt',
          ts: BASE_TS + 200,
          kind: 'action_started',
          callId: 'g1-call-1',
          tool: 'read_file',
          category: 'inspect',
          targetPath: 'src/auth.ts',
        },
      ],
    });

    // Case 2: unknown OTLP agent with empty cwd ('')
    otlpReceiver.emit({
      sessionId: 'sess-empty-cwd',
      agentType: 'opencode',
      cwd: '',
      sourcePath: 'otlp://opencode/sess-empty-cwd',
      ingestSource: 'otlp',
      events: makePromptAndToolFacts('sess-empty-cwd', 'opencode', '', 'oc', 500),
    });

    const snapshots = daemon.getSnapshots();
    const geminiSnap = snapshots.find((s) => s.sessionId === 'sess-1');
    const opencodeSnap = snapshots.find((s) => s.sessionId === 'sess-empty-cwd');

    expect(geminiSnap).toBeDefined();
    expect(geminiSnap?.agentType).toBe('gemini-cli');
    expect(geminiSnap?.projectName).toBe('alpha-app');
    expect(geminiSnap?.liveState).toBe('executing_tool');
    expect(geminiSnap?.projection.turns).toHaveLength(1);
    expect(geminiSnap?.projection.turns[0]?.userPrompt).toBe('Inspect auth handler');

    expect(opencodeSnap).toBeDefined();
    expect(opencodeSnap?.agentType).toBe('opencode');
    expect(opencodeSnap?.cwd).toBe('otlp://opencode');
    expect(opencodeSnap?.projectName).toBe('opencode');
    expect(opencodeSnap?.liveState).toBe('thinking');
    expect(opencodeSnap?.projection.turns).toHaveLength(1);

    const workspaces = daemon.getWorkspaces();
    const alphaWs = workspaces.find((w) => w.projectName === 'alpha-app');
    const opencodeWs = workspaces.find((w) => w.projectName === 'opencode');
    expect(alphaWs).toBeDefined();
    expect(alphaWs?.agentTypes).toContain('gemini-cli');
    expect(opencodeWs).toBeDefined();
    expect(opencodeWs?.cwd).toBe('otlp://opencode');
    expect(opencodeWs?.agentTypes).toContain('opencode');
  });

  it('b) deduplicates OTLP batches when a richer local disk tailer already owns the sessionId', async () => {
    const { homeDir, vigilRoot } = createIsolatedDirs();
    const ingestion = new ControlledIngestion();
    const otlpReceiver = new MockOtlpReceiver();
    const ipc = new MemoryIpcServer();

    const daemon = new LiveDaemon({
      ingestion,
      otlpReceiver,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      now: () => BASE_TS + 2_000,
      broadcastDebounceMs: 0,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const diskPath = '/tmp/claude/sess-2.jsonl';
    const cwd = '/tmp/workspace/claude-proj';

    // Disk tailer emits first
    ingestion.emit({
      sessionId: 'sess-2',
      agentType: 'claude-code',
      cwd,
      sourcePath: diskPath,
      reset: true,
      events: makePromptAndToolFacts('sess-2', 'claude-code', cwd, 'disk-2'),
    });

    const beforeOtlp = daemon.getSnapshots().find((s) => s.sessionId === 'sess-2');
    expect(beforeOtlp).toBeDefined();
    expect(beforeOtlp?.sourcePath).toBe(diskPath);
    const initialFactCount = beforeOtlp?.projection.summary.totalFacts ?? 0;
    expect(initialFactCount).toBe(4);

    // Duplicate OTLP batch arrives for the same sessionId
    otlpReceiver.emit({
      sessionId: 'sess-2',
      agentType: 'claude-code',
      cwd,
      sourcePath: 'otlp://claude-code/sess-2',
      ingestSource: 'otlp',
      events: makePromptAndToolFacts('sess-2', 'claude-code', cwd, 'otlp-dup-2', 100),
    });

    expect(otlpReceiver.recordDeduplicatedBatchSpy).toHaveBeenCalledTimes(1);
    expect(otlpReceiver.getStatus().deduplicatedBatches).toBe(1);

    const afterOtlp = daemon.getSnapshots().find((s) => s.sessionId === 'sess-2');
    expect(afterOtlp?.sourcePath).toBe(diskPath);
    expect(afterOtlp?.projection.summary.totalFacts).toBe(initialFactCount);
  });

  it('c) upgrades OTLP-first session to disk ownership on reset takeover and deduplicates later OTLP batches', async () => {
    const { homeDir, vigilRoot } = createIsolatedDirs();
    const ingestion = new ControlledIngestion();
    const otlpReceiver = new MockOtlpReceiver();
    const ipc = new MemoryIpcServer();

    const daemon = new LiveDaemon({
      ingestion,
      otlpReceiver,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      now: () => BASE_TS + 3_000,
      broadcastDebounceMs: 0,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const cwd = '/tmp/workspace/codex-proj';
    const diskPath = '/tmp/codex/sess-3.jsonl';

    // OTLP batch arrives first
    otlpReceiver.emit({
      sessionId: 'sess-3',
      agentType: 'codex',
      cwd,
      sourcePath: 'otlp://codex/sess-3',
      ingestSource: 'otlp',
      events: makePromptAndToolFacts('sess-3', 'codex', cwd, 'otlp-3'),
    });

    const initialSnap = daemon.getSnapshots().find((s) => s.sessionId === 'sess-3');
    expect(initialSnap?.sourcePath).toBe('otlp://codex/sess-3');
    expect(initialSnap?.projection.summary.totalFacts).toBe(4);

    // Disk tailer discovers the real JSONL file and replays with reset: true
    ingestion.emit({
      sessionId: 'sess-3',
      agentType: 'codex',
      cwd,
      sourcePath: diskPath,
      ingestSource: 'disk',
      reset: true,
      events: [
        ...makePromptAndToolFacts('sess-3', 'codex', cwd, 'disk-3', 500),
        {
          id: 'disk-3-note',
          parentId: 'disk-3-end',
          ts: BASE_TS + 900,
          kind: 'assistant_note',
          text: 'Completed inspection',
          hasThinking: false,
          stopReason: 'end_turn',
        },
      ],
    });

    const afterTakeover = daemon.getSnapshots().find((s) => s.sessionId === 'sess-3');
    expect(afterTakeover?.sourcePath).toBe(diskPath);
    expect(afterTakeover?.projection.summary.totalFacts).toBe(5);

    // Subsequent OTLP batch for sess-3 must now be deduplicated
    otlpReceiver.emit({
      sessionId: 'sess-3',
      agentType: 'codex',
      cwd,
      sourcePath: 'otlp://codex/sess-3',
      ingestSource: 'otlp',
      events: makePromptAndToolFacts('sess-3', 'codex', cwd, 'otlp-later-3', 1_200),
    });

    expect(otlpReceiver.recordDeduplicatedBatchSpy).toHaveBeenCalledTimes(1);
    const afterLaterOtlp = daemon.getSnapshots().find((s) => s.sessionId === 'sess-3');
    expect(afterLaterOtlp?.sourcePath).toBe(diskPath);
    expect(afterLaterOtlp?.projection.summary.totalFacts).toBe(5);
  });

  it('d) serves otlpReceiver in UnixSocketServer snapshot and handles otlp_receiver_get / otlp_receiver_config / invalid port', async () => {
    const { homeDir, vigilRoot } = createIsolatedDirs();
    const socketPath = join(homeDir, 'pulse.sock');
    const server = new UnixSocketServer({ socketPath });
    const ingestion = new ControlledIngestion();
    const otlpReceiver = new MockOtlpReceiver({ enabled: true, port: 12138 });

    const daemon = new LiveDaemon({
      ingestion,
      otlpReceiver,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      now: () => BASE_TS + 4_000,
      broadcastDebounceMs: 0,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Subscribe -> initial snapshot contains otlpReceiver; otlp_receiver_get -> otlp_receiver_status
    const initialMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'subscribe' }, { type: 'otlp_receiver_get' }],
      (msgs) =>
        msgs.some((m) => m.type === 'snapshot') &&
        msgs.some((m) => m.type === 'otlp_receiver_status'),
    );

    const snapshotMsg = initialMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
    );
    expect(snapshotMsg?.otlpReceiver).toBeDefined();
    expect(snapshotMsg?.otlpReceiver?.enabled).toBe(true);
    expect(snapshotMsg?.otlpReceiver?.port).toBe(12138);
    expect(snapshotMsg?.otlpReceiver?.state).toBe('listening');

    const getStatusMsg = initialMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'otlp_receiver_status' }> =>
        m.type === 'otlp_receiver_status',
    );
    expect(getStatusMsg?.status.port).toBe(12138);
    expect(getStatusMsg?.status.enabled).toBe(true);

    // 2. otlp_receiver_config { enabled: false, port: 12139 } -> invokes handler & broadcasts otlp_receiver_status
    const configMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'subscribe' }, { type: 'otlp_receiver_config', enabled: false, port: 12139 }],
      (msgs) =>
        msgs.some((m) => m.type === 'snapshot') &&
        msgs.some(
          (m) =>
            m.type === 'otlp_receiver_status' &&
            m.status.enabled === false &&
            m.status.port === 12139,
        ),
    );

    expect(otlpReceiver.reconfigureSpy).toHaveBeenCalledWith({ enabled: false, port: 12139 });
    const updatedStatus = configMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'otlp_receiver_status' }> =>
        m.type === 'otlp_receiver_status',
    );
    expect(updatedStatus?.status.enabled).toBe(false);
    expect(updatedStatus?.status.port).toBe(12139);
    expect(updatedStatus?.status.state).toBe('disabled');

    // 3. Invalid port (99999) returns error cleanly without crashing server
    const invalidMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_receiver_config', port: 99999 }],
      (msgs) => msgs.some((m) => m.type === 'error'),
    );
    const errorMsg = invalidMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'error' }> => m.type === 'error',
    );
    expect(errorMsg).toBeDefined();
    expect(errorMsg?.message).toContain('1024..65535');

    // Server still responds normally after invalid port
    const pingMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'ping' }],
      (msgs) => msgs.some((m) => m.type === 'pong'),
    );
    expect(pingMsgs.some((m) => m.type === 'pong')).toBe(true);
  });

  it('e) handles otlp_tool_control install/uninstall, invalid params, and syncs installed endpoints on port change', async () => {
    const { homeDir, vigilRoot } = createIsolatedDirs();
    const socketPath = join(homeDir, 'pulse.sock');
    const server = new UnixSocketServer({ socketPath });
    const ingestion = new ControlledIngestion();
    const otlpReceiver = new MockOtlpReceiver({ enabled: true, port: 12138 });
    const otlpToolIntegrations = new MockOtlpToolIntegrations();

    const daemon = new LiveDaemon({
      ingestion,
      otlpReceiver,
      otlpToolIntegrations,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      now: () => BASE_TS + 5_000,
      broadcastDebounceMs: 0,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. otlp_receiver_get returns integrations populated by OtlpToolIntegrationPort
    const getMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_receiver_get' }],
      (msgs) => msgs.some((m) => m.type === 'otlp_receiver_status'),
    );
    const initialStatus = getMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'otlp_receiver_status' }> =>
        m.type === 'otlp_receiver_status',
    );
    expect(initialStatus?.status.integrations).toHaveLength(2);
    expect(
      initialStatus?.status.integrations?.find((i) => i.toolId === 'opencode')?.installed,
    ).toBe(false);

    // 2. otlp_tool_control install opencode -> broadcasts updated integrations
    const installMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_tool_control', toolId: 'opencode', action: 'install' }],
      (msgs) =>
        msgs.some(
          (m) =>
            m.type === 'otlp_receiver_status' &&
            m.status.integrations?.some((i) => i.toolId === 'opencode' && i.installed) === true,
        ),
    );
    expect(otlpToolIntegrations.installSpy).toHaveBeenCalledWith(
      'opencode',
      'http://127.0.0.1:12138/v1/logs',
    );
    const installedStatus = installMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'otlp_receiver_status' }> =>
        m.type === 'otlp_receiver_status',
    );
    expect(
      installedStatus?.status.integrations?.find((i) => i.toolId === 'opencode')?.configuredEndpoint,
    ).toBe('http://127.0.0.1:12138/v1/logs');

    // 3. otlp_receiver_config changing port -> syncs installed endpoints and returns updated integrations
    const portSyncMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_receiver_config', port: 12140 }],
      (msgs) =>
        msgs.some((m) => m.type === 'otlp_receiver_status' && m.status.port === 12140),
    );
    expect(otlpToolIntegrations.syncSpy).toHaveBeenCalledWith('http://127.0.0.1:12140/v1/logs');
    const syncedStatus = portSyncMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'otlp_receiver_status' }> =>
        m.type === 'otlp_receiver_status',
    );
    expect(
      syncedStatus?.status.integrations?.find((i) => i.toolId === 'opencode')?.configuredEndpoint,
    ).toBe('http://127.0.0.1:12140/v1/logs');

    // 4. otlp_tool_control uninstall opencode -> clears installation and broadcasts
    const uninstallMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_tool_control', toolId: 'opencode', action: 'uninstall' }],
      (msgs) =>
        msgs.some(
          (m) =>
            m.type === 'otlp_receiver_status' &&
            m.status.integrations?.some((i) => i.toolId === 'opencode' && !i.installed) === true,
        ),
    );
    expect(otlpToolIntegrations.uninstallSpy).toHaveBeenCalledWith(
      'opencode',
      'http://127.0.0.1:12140/v1/logs',
    );
    const uninstalledStatus = uninstallMsgs.find(
      (m): m is Extract<IpcServerMessage, { type: 'otlp_receiver_status' }> =>
        m.type === 'otlp_receiver_status',
    );
    expect(
      uninstalledStatus?.status.integrations?.find((i) => i.toolId === 'opencode')?.installed,
    ).toBe(false);

    // 5. Invalid toolId & invalid action return IPC error without crashing
    const badToolMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_tool_control', toolId: 'unknown-tool', action: 'install' }],
      (msgs) => msgs.some((m) => m.type === 'error'),
    );
    expect(
      badToolMsgs.find((m): m is Extract<IpcServerMessage, { type: 'error' }> => m.type === 'error')
        ?.message,
    ).toContain('toolId');

    const badActionMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'otlp_tool_control', toolId: 'opencode', action: 'reinstall' }],
      (msgs) => msgs.some((m) => m.type === 'error'),
    );
    expect(
      badActionMsgs.find((m): m is Extract<IpcServerMessage, { type: 'error' }> => m.type === 'error')
        ?.message,
    ).toContain('action');

    const pingMsgs = await sendIpcAndCollect(
      socketPath,
      [{ type: 'ping' }],
      (msgs) => msgs.some((m) => m.type === 'pong'),
    );
    expect(pingMsgs.some((m) => m.type === 'pong')).toBe(true);
  });
});
